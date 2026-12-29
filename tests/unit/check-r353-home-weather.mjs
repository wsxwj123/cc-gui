#!/usr/bin/env node
// r353 W1 白盒单测：
//   - 默认开启 { enabled: true, city: '' } 与损坏自愈
//   - 700ms Hedged 双源 IP 粗定位（主源胜出取消备源、主源慢触发备源并发胜出、主源失败立即切换备源、坐标截断 2 位小数）
//   - 4000ms 总预算闭合与 Geocoding 1800ms 单步子超时
//   - 阶梯退避 60s -> 300s；clearCache() 强中止旧在途并禁旧代际写缓存或污染冷却
//   - 四态优先级：关闭态优先于受限态、受限态读已有缓存但冷未命中零外联
//   - 响应严格白名单与错误日志零明文城市/坐标/IP/URL 泄露
// Run: node tests/unit/check-r353-home-weather.mjs

import assert from 'node:assert/strict';
import {
  WEATHER_CACHE_TTL_MS,
  WEATHER_FAIL_COOLDOWN_MAX_MS,
  WEATHER_FAIL_COOLDOWN_MS,
  WEATHER_GEOJS_URL,
  WEATHER_IPSB_URL,
  createHomeWeatherService,
  parseSafeCoordsPair,
  toSafeWeatherErrorCode,
  truncateCoords2,
} from '../../server/routes/home-weather.js';
import { normalizeHomeWeatherPrefs } from '../../server/routes/prefs.js';

let passed = 0;

async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

function makeMockResponse(objOrStr, { status = 200 } = {}) {
  const text = typeof objOrStr === 'string' ? objOrStr : JSON.stringify(objOrStr);
  const bytes = Buffer.from(text, 'utf8');
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    body: {
      getReader() {
        let sent = false;
        return {
          async read() {
            if (sent) return { done: true, value: undefined };
            sent = true;
            return { done: false, value: bytes };
          },
          async cancel() {},
          releaseLock() {},
        };
      },
    },
    async text() { return text; },
  };
}

console.log('r353 W1 home-weather 白盒单测');

await test('1. normalizeHomeWeatherPrefs 默认开启、严格布尔 false 关闭、损坏自愈、trim 与 \\t 校验', () => {
  assert.deepEqual(normalizeHomeWeatherPrefs(undefined), { enabled: true, city: '' });
  assert.deepEqual(normalizeHomeWeatherPrefs(null), { enabled: true, city: '' });
  assert.deepEqual(normalizeHomeWeatherPrefs('corrupt'), { enabled: true, city: '' });
  assert.deepEqual(normalizeHomeWeatherPrefs([]), { enabled: true, city: '' });
  assert.deepEqual(normalizeHomeWeatherPrefs({ enabled: 'false', city: 'Shanghai' }), { enabled: true, city: 'Shanghai' });
  assert.deepEqual(normalizeHomeWeatherPrefs({ enabled: false, city: 'Shanghai' }), { enabled: false, city: 'Shanghai' });
  assert.deepEqual(normalizeHomeWeatherPrefs({ enabled: true, city: '  \t  ' }), { enabled: true, city: '' });
  assert.deepEqual(normalizeHomeWeatherPrefs({ enabled: true, city: 'Hang\tzhou' }), { enabled: true, city: '' });
  assert.deepEqual(normalizeHomeWeatherPrefs({ enabled: true, city: '  Hangzhou  ' }), { enabled: true, city: 'Hangzhou' });
});

await test('2. parseSafeCoordsPair 严拒空串/null/NaN/越界，truncateCoords2 截断至 2 位小数', () => {
  assert.equal(parseSafeCoordsPair('', '120.1'), null);
  assert.equal(parseSafeCoordsPair(null, 120.1), null);
  assert.equal(parseSafeCoordsPair(91, 120), null);
  assert.equal(parseSafeCoordsPair(30, -181), null);
  assert.equal(parseSafeCoordsPair(NaN, 120), null);
  assert.deepEqual(parseSafeCoordsPair('30.2741', '120.1551'), { lat: 30.2741, lon: 120.1551 });
  assert.deepEqual(truncateCoords2({ lat: 30.2799, lon: -120.1599 }), { lat: 30.27, lon: -120.15 });
});

await test('3. 自动定位 700ms Hedged 回退：主源慢触发备源并发胜出，立刻 abort 主源并 2 位小数查气象', async () => {
  let primaryAborted = false;
  const seenUrls = [];
  const svc = createHomeWeatherService({
    loadPrefs: async () => ({ enabled: true, city: '' }),
    hedgeDelayMs: 30,
    geojsTimeoutMs: 500,
    ipsbTimeoutMs: 300,
    timeoutMs: 1000,
    logger: () => {},
    fetchImpl: async (url, opts) => {
      seenUrls.push(url);
      assert.equal(opts.redirect, 'error');
      assert.deepEqual(Object.keys(opts.headers), ['Accept']);
      if (url === WEATHER_GEOJS_URL) {
        return new Promise((_resolve, reject) => {
          opts.signal.addEventListener('abort', () => {
            primaryAborted = true;
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          });
        });
      }
      if (url === WEATHER_IPSB_URL) {
        return makeMockResponse({ latitude: 31.2398, longitude: 121.4998, city: 'Shanghai', ip: '203.0.113.9' });
      }
      if (url.startsWith('https://api.open-meteo.com/v1/forecast')) {
        assert.ok(url.includes('latitude=31.23&longitude=121.49'), `坐标应截断至 2 位小数，实际: ${url}`);
        return makeMockResponse({ current: { weather_code: 3, wind_speed_10m: 10 } });
      }
      throw new Error(`unexpected ${url}`);
    },
  });

  const res = await svc.resolveWeather();
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'live');
  assert.equal(res.source, 'auto');
  assert.equal(res.weather, 'cloudy');
  assert.equal(res.cached, false);
  assert.equal(primaryAborted, true, '备源先胜出应立即 abort 主源');
  const serialized = JSON.stringify(res);
  for (const secret of ['Shanghai', '31.23', '121.49', '203.0.113.9']) {
    assert.equal(serialized.includes(secret), false, `响应不得含隐私字段: ${secret}`);
  }
});

await test('4. 主源坐标非法/提前失败时不等待 700ms 延迟，立即切换备源', async () => {
  const start = Date.now();
  const svc = createHomeWeatherService({
    loadPrefs: async () => ({ enabled: true, city: '' }),
    hedgeDelayMs: 500,
    timeoutMs: 1500,
    logger: () => {},
    fetchImpl: async (url) => {
      if (url === WEATHER_GEOJS_URL) return makeMockResponse({ latitude: '999', longitude: '120' });
      if (url === WEATHER_IPSB_URL) return makeMockResponse({ latitude: 39.916, longitude: 116.397 });
      if (url.startsWith('https://api.open-meteo.com/v1/forecast')) {
        return makeMockResponse({ current: { weather_code: 73, wind_speed_10m: 8 } });
      }
      throw new Error('unexpected');
    },
  });
  const res = await svc.resolveWeather();
  const elapsed = Date.now() - start;
  assert.equal(res.weather, 'snow');
  assert.equal(res.source, 'auto');
  assert.ok(elapsed < 350, `主源提前失败应立即启备源无需苦等 500ms，实际 ${elapsed}ms`);
});

await test('5. 四态优先级：关闭态优先于受限态；受限态有缓存读缓存、冷未命中零外联且不置 fallback', async () => {
  let pref = { enabled: true, city: 'Hangzhou' };
  let fetchCount = 0;
  let nowTs = 1_700_000_000_000;
  const svc = createHomeWeatherService({
    loadPrefs: async () => pref,
    now: () => nowTs,
    logger: () => {},
    fetchImpl: async (url) => {
      fetchCount += 1;
      if (url.startsWith('https://geocoding-api.open-meteo.com/')) {
        return makeMockResponse({ results: [{ latitude: 30.27, longitude: 120.15 }] });
      }
      return makeMockResponse({ current: { weather_code: 61, wind_speed_10m: 15 } });
    },
  });

  // 受限态冷未命中：0 外联，不置 fallback
  const rCold = await svc.resolveWeather({ restricted: true });
  assert.deepEqual(rCold, { ok: true, mode: 'offline', source: 'offline', weather: 'clear' });
  assert.equal(fetchCount, 0);

  // 本机预热缓存
  const rLive = await svc.resolveWeather({ restricted: false });
  assert.equal(rLive.mode, 'live');
  assert.equal(rLive.source, 'city');
  assert.equal(rLive.weather, 'rain');
  assert.equal(fetchCount, 2);

  // 受限态命中缓存返回 live 且 0 新增外联
  const rHit = await svc.resolveWeather({ restricted: true });
  assert.equal(rHit.mode, 'live');
  assert.equal(rHit.cached, true);
  assert.equal(rHit.weather, 'rain');
  assert.equal(fetchCount, 2);

  // 即使缓存仍有效，关闭态优先于受限态与缓存
  pref = { enabled: false, city: 'Hangzhou' };
  const rOff = await svc.resolveWeather({ restricted: true });
  assert.deepEqual(rOff, { ok: true, mode: 'offline', source: 'offline', weather: 'clear' });
  assert.equal(fetchCount, 2);

  // 重新开启且缓存过期后，受限态仍零外联
  pref = { enabled: true, city: 'Hangzhou' };
  nowTs += WEATHER_CACHE_TTL_MS + 1000;
  const rExpired = await svc.resolveWeather({ restricted: true });
  assert.deepEqual(rExpired, { ok: true, mode: 'offline', source: 'offline', weather: 'clear' });
  assert.equal(fetchCount, 2);
});

await test('6. 阶梯退避 60s -> 300s，clearCache() 强中止旧在途且旧代际失败不污染新冷却', async () => {
  let nowTs = 2_000_000_000_000;
  let calls = 0;
  let shouldFail = true;
  const logs = [];
  const svc = createHomeWeatherService({
    loadPrefs: async () => ({ enabled: true, city: 'Chengdu' }),
    now: () => nowTs,
    logger: (c) => logs.push(c),
    fetchImpl: async (url) => {
      calls += 1;
      if (shouldFail) {
        // 模拟 undici 报错把带城市与坐标的 URL 塞进 err.message
        throw new Error(`fetch failed for ${url} at 30.67,104.06 Chengdu 203.0.113.5`);
      }
      if (url.startsWith('https://geocoding-api.open-meteo.com/')) {
        return makeMockResponse({ results: [{ latitude: 30.67, longitude: 104.06 }] });
      }
      return makeMockResponse({ current: { weather_code: 0, wind_speed_10m: 5 } });
    },
  });

  // 第 1 次失败 -> 冷却 60s
  const f1 = await svc.resolveWeather();
  assert.equal(f1.fallback, true);
  assert.equal(calls, 1);
  // 日志严禁出现城市/坐标/URL/IP
  assert.equal(logs.length, 1);
  assert.equal(logs[0], 'WEATHER_UPSTREAM_ERROR');
  assert.equal(logs.join(' ').includes('Chengdu'), false);
  assert.equal(logs.join(' ').includes('30.67'), false);
  assert.equal(logs.join(' ').includes('http'), false);

  nowTs += WEATHER_FAIL_COOLDOWN_MS - 1000;
  await svc.resolveWeather();
  assert.equal(calls, 1, '第 1 次失败后 60s 内处于冷却');

  // 超过 60s 发生第 2 次连续失败 -> 冷却升至 300s
  nowTs += 2000;
  await svc.resolveWeather();
  assert.equal(calls, 2);

  nowTs += WEATHER_FAIL_COOLDOWN_MS + 10_000;
  await svc.resolveWeather();
  assert.equal(calls, 2, '连续 2 次失败后应升阶为 300s 冷却');

  nowTs += WEATHER_FAIL_COOLDOWN_MAX_MS;
  shouldFail = false;
  const okRes = await svc.resolveWeather();
  assert.equal(okRes.mode, 'live');
  assert.equal(calls, 4);

  // clearCache() 强中止旧在途，绝不发后续 Forecast，且旧代际失败不写冷却
  let forecastCallsAfterClear = 0;
  let geoAborted = false;
  let slowMode = true;
  const svc2 = createHomeWeatherService({
    loadPrefs: async () => ({ enabled: true, city: 'Wuhan' }),
    now: () => nowTs,
    logger: () => {},
    fetchImpl: async (url, opts) => {
      if (url.startsWith('https://geocoding-api.open-meteo.com/')) {
        if (slowMode) {
          return new Promise((_resolve, reject) => {
            opts.signal.addEventListener('abort', () => {
              geoAborted = true;
              reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            });
          });
        }
        return makeMockResponse({ results: [{ latitude: 30.59, longitude: 114.30 }] });
      }
      forecastCallsAfterClear += 1;
      return makeMockResponse({ current: { weather_code: 0, wind_speed_10m: 5 } });
    },
  });

  const pSlow = svc2.resolveWeather();
  await new Promise((r) => setTimeout(r, 10));
  svc2.clearCache();
  const rSlow = await pSlow;
  assert.equal(geoAborted, true, 'clearCache 必须立即 abort 旧在途请求');
  assert.equal(forecastCallsAfterClear, 0, '旧在途被中止后绝不得续发 Forecast');
  assert.equal(rSlow.fallback, true);

  // 立即新发起请求不应命中旧代际冷却
  slowMode = false;
  const rFresh = await svc2.resolveWeather();
  assert.equal(rFresh.mode, 'live', '旧代际失败不得污染新代际冷却');
  assert.equal(forecastCallsAfterClear, 1);
});

await test('7. Geocoding 1800ms 单步子超时与 toSafeWeatherErrorCode 脱敏', async () => {
  assert.equal(toSafeWeatherErrorCode(new Error('https://secret.example/?lat=1&lon=2')), 'WEATHER_UPSTREAM_ERROR');
  assert.equal(toSafeWeatherErrorCode(Object.assign(new Error('x'), { name: 'TimeoutError' })), 'WEATHER_UPSTREAM_TIMEOUT');

  let geoAborted = false;
  const start = Date.now();
  const svc = createHomeWeatherService({
    loadPrefs: async () => ({ enabled: true, city: 'Xian' }),
    geocodingTimeoutMs: 40,
    timeoutMs: 500,
    logger: () => {},
    fetchImpl: async (_url, opts) => new Promise((_resolve, reject) => {
      opts.signal.addEventListener('abort', () => {
        geoAborted = true;
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      });
    }),
  });
  const res = await svc.resolveWeather();
  const elapsed = Date.now() - start;
  assert.equal(geoAborted, true);
  assert.equal(res.fallback, true);
  assert.ok(elapsed < 250, `Geocoding 单步子超时应早于总超时触发，实际 ${elapsed}ms`);
});

console.log(`\ncheck-r353-home-weather: ${passed} passed, 0 failed`);
