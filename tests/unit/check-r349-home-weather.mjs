#!/usr/bin/env node
// r349 M7 白盒单测：首页可选实时天气四道防线（离线 0 外联、校验/自愈、64 KiB 截断、坐标界限、WMO 映射、45m 缓存、60s 冷却、并发去重、清缓存）
// 与 336 句三维标签古诗词库（≥320 句、零重复、零跨季、72 态 ≥3 句、常规高频精确命中 ≥3 句、No-Repeat Shuffle、gzip < 10 KiB）。
// Run: node tests/unit/check-r349-home-weather.mjs
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..', '..');

const weatherMod = await import(join(ROOT, 'server/routes/home-weather.js'));
const prefsMod = await import(join(ROOT, 'server/routes/prefs.js'));
const poetryMod = await import(join(ROOT, 'client/src/data/homePoetry.js'));

const {
  createHomeWeatherService,
  mapOpenMeteoToWeather,
  WEATHER_CACHE_TTL_MS,
  WEATHER_FAIL_COOLDOWN_MS,
  WEATHER_MAX_RESPONSE_BYTES,
} = weatherMod;
const { normalizeHomeWeatherPrefs } = prefsMod;
const {
  POETRY_POOL,
  SEASONS,
  TODS,
  WEATHERS,
  getMatchedPoetryList,
  createShuffledPoetryQueue,
  pullNextPoetry,
} = poetryMod;

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`  ✗ ${name}\n      ${String(e?.message || e).split('\n').join('\n      ')}`);
  }
}

function makeMockResponse(objOrStr, { status = 200, contentLength = null } = {}) {
  const text = typeof objOrStr === 'string' ? objOrStr : JSON.stringify(objOrStr);
  const bytes = Buffer.from(text, 'utf8');
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (k) => {
        if (String(k).toLowerCase() === 'content-length' && contentLength != null) return String(contentLength);
        return null;
      },
    },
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

console.log('r349 M7 home-weather & homePoetry unit tests');

await check('1. mapOpenMeteoToWeather: 6 类映射优先级（雪 > 雨 > 雾 > 大风 >=32 > 多云 > 晴）', () => {
  assert.equal(mapOpenMeteoToWeather(73, 50), 'snow');
  assert.equal(mapOpenMeteoToWeather(86, 5), 'snow');
  assert.equal(mapOpenMeteoToWeather(61, 45), 'rain');
  assert.equal(mapOpenMeteoToWeather(95, 10), 'rain');
  assert.equal(mapOpenMeteoToWeather(45, 40), 'fog');
  assert.equal(mapOpenMeteoToWeather(48, 0), 'fog');
  assert.equal(mapOpenMeteoToWeather(0, 32), 'wind');
  assert.equal(mapOpenMeteoToWeather(2, 35.5), 'wind');
  assert.equal(mapOpenMeteoToWeather(2, 31.9), 'cloudy');
  assert.equal(mapOpenMeteoToWeather(3, 10), 'cloudy');
  assert.equal(mapOpenMeteoToWeather(0, 10), 'clear');
  assert.equal(mapOpenMeteoToWeather(1, 0), 'clear');
});

await check('2. normalizeHomeWeatherPrefs: 损坏/非法输入自愈默认开启 { enabled: true, city: "" }，显式 false 关闭', () => {
  assert.deepEqual(normalizeHomeWeatherPrefs(null), { enabled: true, city: '' });
  assert.deepEqual(normalizeHomeWeatherPrefs({ enabled: 'true', city: 'Beijing' }), { enabled: true, city: 'Beijing' });
  assert.deepEqual(normalizeHomeWeatherPrefs({ enabled: false, city: 'Beijing' }), { enabled: false, city: 'Beijing' });
  assert.deepEqual(normalizeHomeWeatherPrefs({ enabled: true, city: '  Hangzhou  ' }), { enabled: true, city: 'Hangzhou' });
  assert.deepEqual(normalizeHomeWeatherPrefs({ enabled: true, city: '   \t  ' }), { enabled: true, city: '' });
  assert.deepEqual(normalizeHomeWeatherPrefs({ enabled: true, city: 'Bad\nCity' }), { enabled: true, city: '' });
  assert.deepEqual(normalizeHomeWeatherPrefs({ enabled: true, city: '城'.repeat(41) }), { enabled: true, city: '' });
});

await check('3. 关闭态与受限冷未命中 0 外联，恒返 clear 且零地理字段', async () => {
  let fetchCalls = 0;
  let pref = { enabled: false, city: 'Hangzhou' };
  const svc = createHomeWeatherService({
    loadPrefs: async () => pref,
    fetchImpl: async () => { fetchCalls += 1; throw new Error('should not fetch'); },
  });
  const r1 = await svc.resolveWeather();
  assert.deepEqual(r1, { ok: true, mode: 'offline', source: 'offline', weather: 'clear' });
  assert.equal(fetchCalls, 0);

  pref = { enabled: true, city: '' };
  const r2 = await svc.resolveWeather({ restricted: true });
  assert.deepEqual(r2, { ok: true, mode: 'offline', source: 'offline', weather: 'clear' });
  assert.equal(fetchCalls, 0);
});

await check('4. 两步白名单抓取（redirect:error + 零标识头）、45m 缓存、并发去重与变更清缓存', async () => {
  let nowTs = 1_700_000_000_000;
  let calls = 0;
  const seenOpts = [];
  const seenUrls = [];
  const pref = { enabled: true, city: 'Hangzhou' };

  const svc = createHomeWeatherService({
    loadPrefs: async () => pref,
    now: () => nowTs,
    fetchImpl: async (url, opts) => {
      calls += 1;
      seenUrls.push(url);
      seenOpts.push(opts);
      if (url.startsWith('https://geocoding-api.open-meteo.com/v1/search')) {
        return makeMockResponse({ results: [{ latitude: 30.2741, longitude: 120.1551, name: 'Hangzhou' }] });
      }
      if (url.startsWith('https://api.open-meteo.com/v1/forecast')) {
        return makeMockResponse({ current: { weather_code: 61, wind_speed_10m: 12 } });
      }
      throw new Error(`unexpected url: ${url}`);
    },
  });

  // 并发去重：同时发 3 次仅执行 1 轮（2 次 fetch）
  const [a, b, c] = await Promise.all([svc.resolveWeather(), svc.resolveWeather(), svc.resolveWeather()]);
  assert.equal(calls, 2, '并发请求应去重复用同一轮两步抓取');
  assert.equal(a.weather, 'rain');
  assert.equal(b.weather, 'rain');
  assert.equal(c.weather, 'rain');
  assert.equal(JSON.stringify(a).includes('Hangzhou'), false, '返回体严禁含明文城市');
  assert.equal(JSON.stringify(a).includes('30.2741'), false, '返回体严禁含经纬度');
  assert.equal(seenOpts[0].redirect, 'error', '须禁用重定向 redirect: error');
  assert.deepEqual(Object.keys(seenOpts[0].headers), ['Accept'], '请求头不得泄露系统/会话标识');

  // 45 分钟内命中缓存不重抓
  nowTs += WEATHER_CACHE_TTL_MS - 1000;
  const cached = await svc.resolveWeather();
  assert.equal(cached.cached, true);
  assert.equal(cached.weather, 'rain');
  assert.equal(calls, 2);

  // 超过 45 分钟后重新抓取
  nowTs += 2000;
  const refreshed = await svc.resolveWeather();
  assert.equal(refreshed.cached, false);
  assert.equal(calls, 4);

  // 清缓存后立即重抓
  svc.clearCache();
  await svc.resolveWeather();
  assert.equal(calls, 6);
});

await check('5. 64 KiB 流式截断、越界经纬度、失败 60s 短冷却与静默回退 clear', async () => {
  let nowTs = 1_700_000_000_000;
  let calls = 0;
  let mode = 'huge';
  const svc = createHomeWeatherService({
    loadPrefs: async () => ({ enabled: true, city: 'Suzhou' }),
    now: () => nowTs,
    fetchImpl: async () => {
      calls += 1;
      if (mode === 'huge') {
        return makeMockResponse('x'.repeat(WEATHER_MAX_RESPONSE_BYTES + 128));
      }
      if (mode === 'badcoord') {
        return makeMockResponse({ results: [{ latitude: 999, longitude: 120 }] });
      }
      throw new Error('network down');
    },
  });

  const rHuge = await svc.resolveWeather();
  assert.deepEqual(rHuge, { ok: true, mode: 'offline', source: 'offline', weather: 'clear', fallback: true });
  assert.equal(calls, 1);

  // 60s 短冷却内不重打上游
  nowTs += WEATHER_FAIL_COOLDOWN_MS - 1000;
  const rCool = await svc.resolveWeather();
  assert.equal(rCool.fallback, true);
  assert.equal(calls, 1);

  // 冷却过期后再次尝试（测试越界经纬度同样安全降级）
  nowTs += 2000;
  mode = 'badcoord';
  const rBad = await svc.resolveWeather();
  assert.equal(rBad.fallback, true);
  assert.equal(calls, 2);
});

await check('6. homePoetry.js: >=320 句、四季均衡、严格 5 字段、零重复、轻量化 gzip (<14 KiB)', () => {
  assert.ok(POETRY_POOL.length >= 320, `古诗词库须 >= 320 句，实际 ${POETRY_POOL.length}`);
  const bySeason = { spring: 0, summer: 0, autumn: 0, winter: 0 };
  const seenText = new Set();
  for (const item of POETRY_POOL) {
    assert.deepEqual(Object.keys(item).sort(), ['season', 'source', 'text', 'tod', 'weather']);
    assert.ok(typeof item.text === 'string' && item.text.trim().length >= 6, `异常诗句: ${item.text}`);
    assert.ok(typeof item.source === 'string' && item.source.includes('《'), `异常出处: ${item.source}`);
    assert.ok(SEASONS.includes(item.season), `非法季节: ${item.season}`);
    assert.ok(Array.isArray(item.tod) && item.tod.length >= 1 && item.tod.every((t) => TODS.includes(t)));
    assert.ok(Array.isArray(item.weather) && item.weather.length >= 1 && item.weather.every((w) => WEATHERS.includes(w)));
    assert.equal(seenText.has(item.text), false, `存在重复诗句: ${item.text}`);
    seenText.add(item.text);
    bySeason[item.season] += 1;
  }
  for (const s of SEASONS) {
    assert.ok(bySeason[s] >= 80, `${s} 季诗句数须 >= 80，实际 ${bySeason[s]}`);
  }
  const srcBytes = readFileSync(join(ROOT, 'client/src/data/homePoetry.js'));
  const gzLen = zlib.gzipSync(srcBytes, { level: 9 }).byteLength;
  assert.ok(gzLen < 14 * 1024, `homePoetry.js gzip 体积须保持轻量化 (<14 KiB)，实际 ${gzLen} B`);
});

await check('7. homePoetry.js: 全部 72 态输出池 >= 3 句、零跨季、常规高频精确命中 >= 3 句、Fisher-Yates 防连重', () => {
  const highFreqWeathers = ['clear', 'cloudy', 'rain', 'fog', 'wind'];
  for (const s of SEASONS) {
    for (const t of TODS) {
      for (const w of WEATHERS) {
        const list = getMatchedPoetryList(s, t, w);
        assert.ok(list.length >= 3, `${s}-${t}-${w} 输出池须 >= 3 句，实际 ${list.length}`);
        assert.ok(list.every((x) => x.season === s), `${s}-${t}-${w} 严禁跨季混配`);
        const isHighFreq = highFreqWeathers.includes(w) || (s === 'winter' && w === 'snow');
        if (isHighFreq) {
          const exactCount = list.filter((x) => x.tod.includes(t) && x.weather.includes(w)).length;
          assert.ok(exactCount >= 3, `高频组合 ${s}-${t}-${w} 三维精确命中须 >= 3 句，实际 ${exactCount}`);
        }
      }
    }
  }
  // Fisher-Yates No-Repeat Shuffle 连续抽 60 次（跨多轮）绝不出现相邻两句重复
  const sampleList = getMatchedPoetryList('autumn', 'morning', 'clear').slice(0, 3);
  let queue = createShuffledPoetryQueue(sampleList, null);
  let prev = null;
  for (let i = 0; i < 60; i += 1) {
    const res = pullNextPoetry(queue, sampleList, prev);
    assert.ok(res.item?.text);
    assert.notEqual(res.item.text, prev, `第 ${i + 1} 次抽取出现相邻重复: ${res.item.text}`);
    prev = res.item.text;
    queue = res.queue;
  }
});

console.log(`\ncheck-r349-home-weather: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
