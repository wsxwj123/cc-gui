#!/usr/bin/env node
// r298-media-bridge 完整白盒单测：覆盖 apps / parseLrc / lyrics / mediaService /
// win32 / darwin / linux / Express 路由校验 / 前端 mediaBridge 状态机与不可变冻结。
import assert from 'node:assert/strict';
import express from 'express';
import { EventEmitter } from 'node:events';

import {
  SUPPORTED_APPS, VALID_ACTIONS, VALID_OPEN_APPS,
  matchAppByBundleId, matchAppByWinSource, matchAppByLinuxPlayer,
  parseWindowTitle, sanitizeAppName,
} from '../../server/services/media/apps.js';
import {
  parseLrc, truncatePlainLyrics, cleanTitleForSearch, cleanArtistForSearch,
  createLyricsService, MAX_LYRICS_BYTES, MAX_LRC_LINES, MAX_LRC_LINE_LEN, MAX_PLAIN_LYRICS_LEN,
} from '../../server/services/media/lyrics.js';
import { createMediaService, normalizeMediaStatus } from '../../server/services/media/index.js';
import { createWin32Adapter, WIN32_SCRIPTS_RAW } from '../../server/services/media/win32.js';
import { createDarwinAdapter } from '../../server/services/media/darwin.js';
import { createLinuxAdapter } from '../../server/services/media/linux.js';
import { createMediaRouter, mediaBodyErrorHandler } from '../../server/routes/media.js';
import { createMediaBridge, installMediaBridge } from '../../client/src/utils/mediaBridge.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
}

// ── 1. apps.js：精确 Bundle ID、窗口标题拆分与第三方 appName 清洗 ──
await test('apps: exact macOS Bundle IDs and negative anti-false-positive', () => {
  assert.equal(matchAppByBundleId('com.netease.163music')?.id, 'netease');
  assert.equal(matchAppByBundleId('com.apple.Music')?.id, 'apple-music');
  assert.equal(matchAppByBundleId('com.soda.music')?.id, 'soda');
  assert.equal(matchAppByBundleId('com.netease.uuremote'), null, 'UU远程绝不误判为网易云');
  assert.equal(matchAppByBundleId('com.luna.music'), null);
  assert.equal(VALID_ACTIONS.length, 5);
  assert.equal(VALID_OPEN_APPS.length, 8);
  assert.equal(Object.keys(SUPPORTED_APPS).length, 7);
});

await test('apps: parseWindowTitle title-artist vs artist-title and app-only filtering', () => {
  assert.deepEqual(parseWindowTitle('晴天 - 周杰伦 - 网易云音乐', 'netease'), { title: '晴天', artist: '周杰伦' });
  assert.deepEqual(parseWindowTitle('网易云音乐', 'netease'), { title: '', artist: '' });
  assert.deepEqual(parseWindowTitle('汽水音乐', 'soda'), { title: '', artist: '' });
  assert.deepEqual(parseWindowTitle('Ed Sheeran - Shape of You - Spotify', 'spotify'), { title: 'Shape of You', artist: 'Ed Sheeran' });
  assert.deepEqual(parseWindowTitle('周杰伦 - 晴天', 'spotify'), { title: '晴天', artist: '周杰伦' });
  assert.deepEqual(parseWindowTitle('单标题无歌手\r\n换一行', 'qqmusic'), { title: '单标题无歌手 换一行', artist: '' });
});

await test('apps: sanitizeAppName strips control chars, extensions, AUMID hashes, caps 60 chars', () => {
  assert.equal(sanitizeAppName('C:\\Program Files\\Foobar\\foobar2000.EXE\x00\x1f'), 'foobar2000');
  assert.equal(sanitizeAppName('SomePlayer_8wekyb3d8bbwe!App'), 'SomePlayer');
  assert.equal(sanitizeAppName('VLC.app'), 'VLC');
  const longName = 'A'.repeat(90);
  assert.equal(sanitizeAppName(longName).length, 60);
  assert.equal(matchAppByWinSource('cloudmusic.exe')?.id, 'netease');
  assert.equal(matchAppByWinSource('AppleInc.AppleMusicWin_nzyj5cx40ttqa!App')?.id, 'apple-music');
  assert.equal(matchAppByLinuxPlayer('spotify.instance1234')?.id, 'spotify');
});

// ── 2. parseLrc：偏移方向、小数补零、多时间戳上限、非法秒与裁剪 ──
await test('parseLrc: positive/negative offset, fractional digits, multi-tags, invalid sec', () => {
  const sample = [
    '[ti:晴天]',
    '[ar:周杰伦]',
    '[offset:200]',
    '[00:12.5]第一句',
    '[00:15.25][01:02.123]多点句',
    '[00:18]整秒句',
    '[00:20:50]冒号百分秒',
    '[00:99.00]非法秒应跳过',
    '[00:00.10]归零不负',
    '[00:22.00]   ',
  ].join('\n');
  const lines = parseLrc(sample);
  assert.deepEqual(lines, [
    { timeMs: 0, text: '归零不负' },
    { timeMs: 12300, text: '第一句' },
    { timeMs: 15050, text: '多点句' },
    { timeMs: 17800, text: '整秒句' },
    { timeMs: 20300, text: '冒号百分秒' },
    { timeMs: 61923, text: '多点句' },
  ]);

  // 负 offset 延后显示：rawMs - (-300) = rawMs + 300
  const neg = parseLrc('[offset:-300]\n[00:10.00]延后');
  assert.deepEqual(neg, [{ timeMs: 10300, text: '延后' }]);

  // offset 夹持 ±60000
  const clamp = parseLrc('[offset:-999999]\n[00:01.00]夹持');
  assert.deepEqual(clamp, [{ timeMs: 61000, text: '夹持' }]);
});

await test('parseLrc: per-line 20-tag cap, 2000-line cap, 500-char cap, plainLyrics 100k cap', () => {
  const tags = Array.from({ length: 30 }, (_, i) => `[00:${String(i).padStart(2, '0')}.00]`).join('');
  const cappedTags = parseLrc(`${tags}限流测试`);
  assert.equal(cappedTags.length, 20, '单行最多展开 20 个时间戳');
  assert.equal(cappedTags[0].text, '限流测试', '超出部分标签不得残留进歌词正文');

  const longLine = `[00:01.00]${'歌'.repeat(700)}`;
  const parsedLong = parseLrc(longLine);
  assert.equal(parsedLong[0].text.length, MAX_LRC_LINE_LEN);

  const manyLines = Array.from({ length: 2100 }, (_, i) => {
    const min = Math.floor(i / 60);
    const sec = i % 60;
    return `[${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}.00]line-${i}`;
  }).join('\n');
  assert.equal(parseLrc(manyLines).length, MAX_LRC_LINES);

  const hugePlain = 'x'.repeat(MAX_PLAIN_LYRICS_LEN + 500);
  assert.equal(truncatePlainLyrics(hugePlain).length, MAX_PLAIN_LYRICS_LEN);
  assert.equal(truncatePlainLyrics('   '), null);
});

await test('lyrics search cleaners', () => {
  assert.equal(cleanTitleForSearch('孤勇者 (《英雄联盟》主题曲)'), '孤勇者');
  assert.equal(cleanTitleForSearch('富士山下 (Live)'), '富士山下');
  assert.equal(cleanTitleForSearch('Song - Remastered 2020'), 'Song');
  assert.equal(cleanTitleForSearch('(Pure Brackets)'), '(Pure Brackets)');
  assert.equal(cleanArtistForSearch('周杰伦 / 梁心颐'), '周杰伦');
  assert.equal(cleanArtistForSearch('Artist A feat. Artist B'), 'Artist A');
});

// ── 3. lyrics.js：短路、durationSec>0、纯音乐不二跳、重定向锁死、256KiB、并发/双滑窗、DNS超时 ──
function makeMockResponse({ status = 200, headers = {}, bodyText = '', chunks = null } = {}) {
  const hMap = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const hdrs = { get: (k) => hMap.get(String(k).toLowerCase()) ?? null };
  let cancelled = false;
  let body;
  if (chunks) {
    let idx = 0;
    body = {
      getReader() {
        return {
          async read() {
            if (idx >= chunks.length) return { done: true, value: undefined };
            return { done: false, value: Buffer.from(chunks[idx++]) };
          },
          async cancel() { cancelled = true; },
          releaseLock() {},
        };
      },
      async cancel() { cancelled = true; },
    };
  } else {
    const encoded = Buffer.from(bodyText, 'utf8');
    let sent = false;
    body = {
      getReader() {
        return {
          async read() {
            if (sent) return { done: true, value: undefined };
            sent = true;
            return { done: false, value: encoded };
          },
          async cancel() { cancelled = true; },
          releaseLock() {},
        };
      },
      async cancel() { cancelled = true; },
    };
  }
  return { status, headers: hdrs, body, wasCancelled: () => cancelled };
}

await test('lyrics: disabled toggle short-circuits with zero fetch', async () => {
  let fetched = 0;
  const svc = createLyricsService({
    isEnabled: () => false,
    assertPublicUrl: async () => {},
    fetchImpl: async () => { fetched++; return makeMockResponse(); },
  });
  const res = await svc.getLyrics({ title: '晴天', artist: '周杰伦', durationMs: 269000 });
  assert.equal(res.disabled, true);
  assert.equal(res.cached, false);
  assert.deepEqual(res.lines, []);
  assert.equal(fetched, 0);
});

await test('lyrics: durationMs < 500 omits duration param; instrumental hit skips search hop', async () => {
  const urls = [];
  const svc = createLyricsService({
    isEnabled: () => true,
    assertPublicUrl: async () => {},
    fetchImpl: async (href) => {
      urls.push(href);
      return makeMockResponse({
        status: 200,
        bodyText: JSON.stringify({ instrumental: true, syncedLyrics: null, plainLyrics: null }),
      });
    },
  });
  const r1 = await svc.getLyrics({ title: 'River Flows', artist: 'Yiruma', durationMs: 300 });
  assert.equal(urls.length, 1, '纯音乐精确命中不得二跳');
  assert.equal(new URL(urls[0]).searchParams.has('duration'), false, 'durationSec===0 不传 duration');
  assert.equal(r1.instrumental, true);
  assert.equal(r1.synced, false);
  assert.equal(r1.source, 'lrclib');
  assert.equal(r1.cached, false);

  const r2 = await svc.getLyrics({ title: 'River Flows', artist: 'Yiruma', durationMs: 300 });
  assert.equal(r2.cached, true);
  assert.equal(urls.length, 1, '命中缓存不再发外网请求');
});

await test('lyrics: redirect locks origin+no-credentials; allows 1 same-origin hop; rejects cross/port/cred/2-hop', async () => {
  // 1) 同域 1 跳允许
  {
    let count = 0;
    const svc = createLyricsService({
      isEnabled: () => true,
      assertPublicUrl: async () => {},
      fetchImpl: async () => {
        count++;
        if (count === 1) {
          return makeMockResponse({ status: 302, headers: { location: '/api/get?track_name=ok&artist_name=a' } });
        }
        return makeMockResponse({ status: 200, bodyText: JSON.stringify({ syncedLyrics: '[00:01.00]重定向命中' }) });
      },
    });
    const r = await svc.getLyrics({ title: 'ok', artist: 'a' });
    assert.equal(r.synced, true);
    assert.equal(r.lines[0].text, '重定向命中');
    assert.equal(count, 2);
  }
  // 2) 跨站、非默认端口、带凭证重定向一律拒绝
  for (const badLoc of [
    'https://evil.example/api/get',
    'http://lrclib.net/api/get',
    'https://lrclib.net:8443/api/get',
    'https://user:pass@lrclib.net/api/get',
    'http://127.0.0.1/secret',
  ]) {
    const svc = createLyricsService({
      isEnabled: () => true,
      assertPublicUrl: async () => {},
      fetchImpl: async () => makeMockResponse({ status: 302, headers: { location: badLoc } }),
    });
    const r = await svc.getLyrics({ title: 'bad', artist: 'a' });
    assert.equal(r.code, 'LYRICS_UNAVAILABLE', `应拒绝重定向 ${badLoc}`);
    assert.deepEqual(r.lines, []);
  }
});

await test('lyrics: 256 KiB streaming decompressed body cap cancels stream and degrades gracefully', async () => {
  const bigChunks = [
    'a'.repeat(150 * 1024),
    'b'.repeat(150 * 1024),
  ];
  let mockResp;
  const svc = createLyricsService({
    isEnabled: () => true,
    assertPublicUrl: async () => {},
    fetchImpl: async () => {
      mockResp = makeMockResponse({ status: 200, headers: { 'content-encoding': 'gzip' }, chunks: bigChunks });
      return mockResp;
    },
  });
  const r = await svc.getLyrics({ title: 'bomb', artist: 'x' });
  assert.equal(r.code, 'LYRICS_UNAVAILABLE');
  assert.equal(mockResp.wasCancelled(), true, '超 256KiB 必须立即取消流');
});

await test('lyrics: concurrency <= 2, dual sliding window 6/10s & 20/60s, 429 does not extend, cache bypasses limit', async () => {
  // 并发 <= 2
  {
    const resolvers = [];
    const svc = createLyricsService({
      isEnabled: () => true,
      assertPublicUrl: async () => {},
      fetchImpl: () => new Promise((resolve) => {
        resolvers.push(() => resolve(makeMockResponse({
          status: 200,
          bodyText: JSON.stringify({ syncedLyrics: '[00:01.00]hi' }),
        })));
      }),
    });
    const p1 = svc.getLyrics({ title: 's1', artist: 'a' });
    const p2 = svc.getLyrics({ title: 's2', artist: 'a' });
    await new Promise((r) => setTimeout(r, 15));
    const r3 = await svc.getLyrics({ title: 's3', artist: 'a' });
    assert.equal(r3.rateLimited, true, '第 3 路并发未命中缓存请求应被 429 拦截');
    resolvers.forEach((fn) => fn());
    await Promise.all([p1, p2]);
  }
  // 双滑窗 6/10s 与 20/60s + 缓存命中豁免 + 429 不续期
  {
    let clock = 100_000;
    const svc = createLyricsService({
      isEnabled: () => true,
      now: () => clock,
      assertPublicUrl: async () => {},
      fetchImpl: async () => makeMockResponse({
        status: 200,
        bodyText: JSON.stringify({ syncedLyrics: '[00:01.00]ok' }),
      }),
    });
    for (let i = 1; i <= 6; i++) {
      const r = await svc.getLyrics({ title: `t${i}`, artist: 'a' });
      assert.equal(r.synced, true);
    }
    const rl10 = await svc.getLyrics({ title: 't7', artist: 'a' });
    assert.equal(rl10.rateLimited, true);
    assert.ok(rl10.retryAfterMs > 0);
    // 命中缓存不受限流影响
    const hit = await svc.getLyrics({ title: 't1', artist: 'a' });
    assert.equal(hit.cached, true);
    assert.equal(hit.synced, true);
    // 推进 10s 后 10s 窗清空，继续打到 60s 窗上限 20 次
    clock += 10_001;
    for (let i = 7; i <= 12; i++) assert.equal((await svc.getLyrics({ title: `t${i}`, artist: 'a' })).synced, true);
    clock += 10_001;
    for (let i = 13; i <= 18; i++) assert.equal((await svc.getLyrics({ title: `t${i}`, artist: 'a' })).synced, true);
    clock += 10_001;
    for (let i = 19; i <= 20; i++) assert.equal((await svc.getLyrics({ title: `t${i}`, artist: 'a' })).synced, true);
    const rl60 = await svc.getLyrics({ title: 't21', artist: 'a' });
    assert.equal(rl60.rateLimited, true, '超过 20/60s 应被拦截');
  }
});

await test('lyrics: slow DNS timeout respects deadline without unhandledRejection', async () => {
  let unhandled = 0;
  const onUnhandled = () => { unhandled += 1; };
  process.on('unhandledRejection', onUnhandled);
  try {
    let rejectDnsLate;
    const svc = createLyricsService({
      isEnabled: () => true,
      deadlineMs: 60,
      getSubtimeoutMs: 40,
      assertPublicUrl: () => new Promise((_, reject) => { rejectDnsLate = reject; }),
      fetchImpl: async () => { throw new Error('should not fetch'); },
    });
    const r = await svc.getLyrics({ title: 'dns-hang', artist: 'a' });
    assert.equal(r.code, 'LYRICS_UNAVAILABLE');
    // 模拟超时之后迟到的 DNS rejection
    rejectDnsLate?.(new Error('LATE_DNS_FAIL'));
    await new Promise((res) => setTimeout(res, 20));
    assert.equal(unhandled, 0, '迟到的 DNS rejection 绝不能触发 UnhandledPromiseRejection');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

// ── 4. mediaService + 跨平台适配器（Win32 / Darwin / Linux） ──
await test('mediaService: cache TTL, refresh min gap, cacheEpoch防脏写, 3-timeout cooldown, control/open throttling', async () => {
  let clock = 10_000;
  let probeCount = 0;
  let releaseFirstProbe;
  const adapter = {
    async getStatus() {
      probeCount++;
      if (probeCount === 1) {
        return { available: true, playing: true, title: '旧歌', artist: 'A', hasTimeline: true, positionMs: 1000, durationMs: 5000, appId: 'spotify', appName: 'Spotify', canControl: true };
      }
      if (probeCount === 2) {
        // 挂起一个慢探测，期间 control 成功并递增 cacheEpoch
        await new Promise((r) => { releaseFirstProbe = r; });
        return { available: true, playing: true, title: '脏旧态', artist: 'A', hasTimeline: true, positionMs: 2000, durationMs: 5000, appId: 'spotify', appName: 'Spotify', canControl: true };
      }
      return { available: true, playing: false, title: '控制后新态', artist: 'B', hasTimeline: true, positionMs: 0, durationMs: 5000, appId: 'spotify', appName: 'Spotify', canControl: true };
    },
    async control(action) {
      if (action === 'prev') throw new Error('boom');
      return { executed: true };
    },
    async openApp(app) {
      if (app === 'kugou') return { opened: false, reason: 'APP_NOT_FOUND' };
      return { opened: true, app: app === 'auto' ? 'netease' : app };
    },
  };
  const svc = createMediaService({ platform: 'darwin', adapter, now: () => clock });

  const s1 = await svc.getStatus();
  assert.equal(s1.title, '旧歌');
  assert.equal(probeCount, 1);

  // 800ms 内常规请求与 200ms 内 refresh=1 保护期均命中缓存
  clock += 100;
  const s1Cache = await svc.getStatus({ refresh: false });
  const s1Prot = await svc.getStatus({ refresh: true });
  assert.equal(s1Cache.updatedAt, s1.updatedAt);
  assert.equal(s1Prot.updatedAt, s1.updatedAt);
  assert.equal(probeCount, 1);

  // 超过 200ms 后 refresh=1 发起 probe #2 并挂起；期间 control 递增 cacheEpoch 并清缓存
  clock += 250;
  const pSlow = svc.getStatus({ refresh: true });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(probeCount, 2);

  // 先测非法 action 400 不消耗 200ms 节流
  const badAct = await svc.control('STOP');
  assert.equal(badAct.status, 400);
  assert.equal(badAct.body.code, 'INVALID_ACTION');

  const ctrlOk = await svc.control('toggle');
  assert.equal(ctrlOk.status, 200);
  assert.equal(ctrlOk.body.executed, true);

  // 50ms 内连发 control 返回 429 且不续期
  clock += 50;
  const ctrlRl = await svc.control('pause');
  assert.equal(ctrlRl.status, 429);
  assert.equal(ctrlRl.body.code, 'RATE_LIMITED');

  // 此时发起新探测 #3，再放行旧探测 #2，验证 #2 不污染缓存且不误清空 #3 的在途句柄
  const sFresh = await svc.getStatus();
  assert.equal(sFresh.title, '控制后新态');
  releaseFirstProbe();
  await pSlow;
  const sVerify = await svc.getStatus();
  assert.equal(sVerify.title, '控制后新态', '旧探测回写必须被 cacheEpoch 拦截');

  // 推进 160ms（距上次已受理共 210ms > 200ms，证明 429 未续期），测试底层抛错映射 502
  clock += 160;
  const ctrlFail = await svc.control('prev');
  assert.equal(ctrlFail.status, 502);
  assert.equal(ctrlFail.body.code, 'CONTROL_FAILED');

  // openApp 非法不耗节流，合法 500ms 节流
  assert.equal((await svc.openApp('calc')).status, 400);
  const open1 = await svc.openApp('auto');
  assert.equal(open1.status, 200);
  assert.equal(open1.body.app, 'netease');
  clock += 100;
  assert.equal((await svc.openApp('kugou')).status, 429);
  clock += 450;
  const openMiss = await svc.openApp('kugou');
  assert.equal(openMiss.status, 200);
  assert.equal(openMiss.body.code, 'APP_NOT_FOUND');

  // 连续 3 次超时冷却 15s
  let timeoutCalls = 0;
  const slowSvc = createMediaService({
    platform: 'win32',
    now: () => clock,
    adapter: {
      async getStatus() {
        timeoutCalls++;
        const e = new Error('timeout');
        e.killed = true;
        throw e;
      },
      async control() { return { executed: false, reason: 'UNAVAILABLE' }; },
      async openApp() { return { opened: false, reason: 'APP_NOT_FOUND' }; },
    },
  });
  for (let i = 0; i < 3; i++) {
    clock += 1000;
    const r = await slowSvc.getStatus({ refresh: true });
    assert.equal(r.ok, true);
    assert.equal(r.available, false);
  }
  assert.equal(timeoutCalls, 3);
  clock += 1000;
  await slowSvc.getStatus({ refresh: true });
  assert.equal(timeoutCalls, 3, '连续 3 次超时后进入 15s 冷却不再调底层');
  clock += 15_000;
  await slowSvc.getStatus({ refresh: true });
  assert.equal(timeoutCalls, 4, '冷却结束后恢复探测');
});

await test('win32 adapter: UTF-8 header, no Add-Type -TypeDefinition, SMTC timeline, process fallback, openApp auto', async () => {
  assert.ok(WIN32_SCRIPTS_RAW.status.startsWith('[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)'));
  assert.equal(WIN32_SCRIPTS_RAW.status.includes('-TypeDefinition'), false, '严禁运行时 C# 编译');
  assert.ok(WIN32_SCRIPTS_RAW.openAuto.includes("Write-Output 'OPENED:netease'"));

  const calls = [];
  const win = createWin32Adapter({
    execFile: async (bin, args, opts) => {
      calls.push({ bin, args, opts });
      if (calls.length === 1) {
        return {
          stdout: JSON.stringify({
            source: 'smtc',
            aumid: 'Spotify.exe',
            playbackStatus: 4,
            title: '晴天',
            artist: '周杰伦',
            album: '叶惠美',
            positionMs: 10_000,
            durationMs: 200_000,
            lastUpdatedMs: 1_000_000,
            nowMs: 1_005_000,
          }),
        };
      }
      if (calls.length === 2) {
        return { stdout: JSON.stringify({ source: 'process', processName: 'cloudmusic', windowTitle: '七里香 - 周杰伦 - 网易云音乐' }) };
      }
      if (calls.length === 3) return { stdout: 'UNAVAILABLE\n' };
      if (calls.length === 4) return { stdout: 'OPENED:spotify\n' };
      return { stdout: 'NOT_FOUND\n' };
    },
  });

  const s1 = await win.getStatus();
  assert.equal(calls[0].opts.windowsHide, true);
  assert.equal(s1.appId, 'spotify');
  assert.equal(s1.positionMs, 15_000, 'Playing 态叠加 now - lastUpdated');
  assert.equal(s1.hasTimeline, true);
  assert.equal(s1.canControl, true);

  const s2 = await win.getStatus();
  assert.equal(s2.appId, 'netease');
  assert.equal(s2.title, '七里香');
  assert.equal(s2.artist, '周杰伦');
  assert.equal(s2.canControl, false, '进程标题回退必须 canControl: false');

  assert.deepEqual(await win.control('toggle'), { executed: false, reason: 'UNAVAILABLE' });
  assert.deepEqual(await win.openApp('auto'), { opened: true, app: 'spotify' });
  assert.deepEqual(await win.openApp('kuwo'), { opened: false, reason: 'APP_NOT_FOUND' });
});

await test('darwin adapter: -1743 per-target isolation, no-player forbids media keys, Music/Spotify units', async () => {
  let clock = 50_000;
  let jxaCalls = [];
  const mac = createDarwinAdapter({
    now: () => clock,
    execFile: async (bin, args) => {
      jxaCalls.push({ bin, args });
      const script = args[3] || '';
      if (bin === 'osascript' && script.includes('readNative')) {
        // 第 1 次：Music 拒绝 -1743，Spotify 正常返回毫秒时长
        if (jxaCalls.length === 1) {
          return {
            stdout: JSON.stringify({
              running: ['com.apple.Music', 'com.spotify.client', 'com.netease.uuremote'],
              native: {
                'com.spotify.client': { playing: true, title: 'Halo', artist: 'Beyonce', album: 'IASF', positionMs: 12_000, durationMs: 261_000, hasTimeline: true },
              },
              denied: ['Music'],
            }),
          };
        }
        // 第 2 次：验证脚本跳过了 Music 但仍查 Spotify
        return {
          stdout: JSON.stringify({
            running: ['com.apple.Music'],
            native: {},
            denied: [],
          }),
        };
      }
      // control 无运行播放器探测
      if (bin === 'osascript' && script.includes('runningApplications') && !script.includes('readNative')) {
        return { stdout: '[]' };
      }
      return { stdout: 'OK' };
    },
  });

  const s1 = await mac.getStatus();
  assert.equal(s1.appId, 'spotify');
  assert.equal(s1.durationMs, 261_000);
  assert.ok(mac._getCooldownUntil('Music') > clock, 'Music 写入 5 分钟冷却');
  assert.equal(mac._getCooldownUntil('Spotify'), 0, 'Spotify 不受 Music 冷却波及');
  assert.equal(mac._getCooldownUntil('System Events'), 0, 'System Events 不受波及');

  // 第 2 次探测：仅 Music 运行且在冷却中 → 确定降级态，脚本内 Music 分支被跳过
  const s2 = await mac.getStatus();
  assert.equal(s2.available, true);
  assert.equal(s2.appId, 'apple-music');
  assert.equal(s2.hasTimeline, false);
  assert.equal(s2.canControl, true);
  assert.ok(jxaCalls[1].args[3].includes("if (false && seen['com.apple.Music'])"));
  assert.ok(jxaCalls[1].args[3].includes("if (true && seen['com.spotify.client'])"));

  // 无运行播放器时 control 直接返回 UNAVAILABLE，严禁调 CGEventPost
  const beforeCtrl = jxaCalls.length;
  const ctrlNone = await mac.control('toggle');
  assert.deepEqual(ctrlNone, { executed: false, reason: 'UNAVAILABLE' });
  assert.equal(jxaCalls.length, beforeCtrl + 1, '只查了运行列表，严禁发送媒体键');
});

await test('linux adapter: \\x1f/\\x1e delimiter safety with | and ::, detached spawn with late error guard', async () => {
  const execCalls = [];
  const spawned = [];
  const fakeChild = Object.assign(new EventEmitter(), { unrefCalled: false, unref() { this.unrefCalled = true; } });
  const lin = createLinuxAdapter({
    env: { DISPLAY: ':0' },
    spawnWindowMs: 25,
    execFile: async (bin, args) => {
      execCalls.push({ bin, args });
      if (bin === 'playerctl' && args[0] === '-a') {
        return {
          stdout: [
            `Paused\x1fvlc\x1fOther\x1fX\x1fY\x1f0\x1f10000000\x1e`,
            `Playing\x1fspotify\x1fTitle | Part :: 1\x1fArtist | B\x1fAlbum :: Z\x1f15000000\x1f240000000\x1e`,
          ].join('\n'),
        };
      }
      if (bin === 'playerctl' && args[0] === '--version') return { stdout: 'v2.4.1' };
      if (bin === 'playerctl' && args[0] === '-p') return { stdout: '' };
      if (bin === 'which' && args[0] === 'spotify') return { stdout: '/usr/bin/spotify' };
      throw Object.assign(new Error('not found'), { code: 1 });
    },
    spawn: (bin, args, opts) => {
      spawned.push({ bin, args, opts });
      return fakeChild;
    },
  });

  const st = await lin.getStatus();
  assert.equal(st.appId, 'spotify');
  assert.equal(st.title, 'Title | Part :: 1');
  assert.equal(st.artist, 'Artist | B');
  assert.equal(st.positionMs, 15_000);
  assert.equal(st.durationMs, 240_000);

  const ctrl = await lin.control('next');
  assert.deepEqual(ctrl, { executed: true });
  assert.deepEqual(execCalls.at(-1).args, ['-p', 'spotify', 'next']);

  const opened = await lin.openApp('spotify');
  assert.deepEqual(opened, { opened: true, app: 'spotify' });
  assert.equal(spawned[0].opts.detached, true);
  assert.equal(spawned[0].opts.shell, undefined, '必须保持默认 shell: false');
  assert.equal(fakeChild.unrefCalled, true);
  // 150ms 窗口后触发异步 error 不应成为未捕获异常
  fakeChild.emit('error', new Error('late async error'));

  // 无图形会话返回 APP_NOT_FOUND
  const headless = createLinuxAdapter({ env: {} });
  assert.deepEqual(await headless.openApp('auto'), { opened: false, reason: 'APP_NOT_FOUND' });
});

// ── 5. Express 路由参数校验与 Cache-Control: no-store ──
await test('routes: query array/nested qs object/401-char blank title/invalid durationMs/no-store', async () => {
  let lyricsEnabled = true;
  let lyricsHits = 0;
  const app = express();
  app.use(express.json());
  app.use('/api', createMediaRouter({
    isLyricsEnabled: () => lyricsEnabled,
    mediaService: createMediaService({
      platform: 'darwin',
      adapter: {
        async getStatus() { return { available: false, canControl: false }; },
        async control() { return { executed: false, reason: 'UNAVAILABLE' }; },
        async openApp() { return { opened: false, reason: 'APP_NOT_FOUND' }; },
      },
    }),
    lyricsService: {
      async getLyrics(params) {
        lyricsHits++;
        return { ok: true, disabled: false, cached: false, synced: false, instrumental: false, lines: [], plainLyrics: null, source: null, _echoDur: params.durationMs };
      },
    },
  }));
  app.use('/api', mediaBodyErrorHandler);

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // status 带 no-store
    const rSt = await fetch(`${base}/api/media/status`);
    assert.equal(rSt.status, 200);
    assert.match(rSt.headers.get('cache-control') || '', /no-store/);

    // 非对象 / 非法 action 400（含 strict JSON parser 拒收的 null body，经 mediaBodyErrorHandler 补齐 no-store 与错误码）
    const rAct = await fetch(`${base}/api/media/control`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '[]' });
    assert.equal(rAct.status, 400);
    assert.equal((await rAct.json()).code, 'INVALID_ACTION');

    const rNullAct = await fetch(`${base}/api/media/control`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: 'null' });
    assert.equal(rNullAct.status, 400);
    assert.match(rNullAct.headers.get('cache-control') || '', /no-store/);
    assert.equal((await rNullAct.json()).code, 'INVALID_ACTION');

    const rNullOpen = await fetch(`${base}/api/media/open`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: 'null' });
    assert.equal(rNullOpen.status, 400);
    assert.match(rNullOpen.headers.get('cache-control') || '', /no-store/);
    assert.equal((await rNullOpen.json()).code, 'INVALID_APP');

    const rNullPref = await fetch(`${base}/api/prefs/media-lyrics`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: 'null' });
    assert.equal(rNullPref.status, 400);
    assert.match(rNullPref.headers.get('cache-control') || '', /no-store/);
    assert.equal((await rNullPref.json()).code, 'INVALID_INPUT');

    // 非法 app 400
    const rApp = await fetch(`${base}/api/media/open`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ app: 'calc' }) });
    assert.equal(rApp.status, 400);
    assert.equal((await rApp.json()).code, 'INVALID_APP');

    // 非法 lyrics query 全返回 400
    const badQueries = [
      '',
      'title=a&title=b',
      'title[foo]=bar',
      `title=${' '.repeat(401)}`,
      `title=${'a'.repeat(201)}`,
      'title=ok&artist=' + 'a'.repeat(201),
      'title=ok&durationMs=-1',
      'title=ok&durationMs=123abc',
      'title=ok&durationMs=999999999',
    ];
    for (const q of badQueries) {
      const r = await fetch(`${base}/api/media/lyrics?${q}`);
      assert.equal(r.status, 400, `非法 query 应返 400: ${q.slice(0, 40)}`);
      assert.equal((await r.json()).code, 'INVALID_QUERY');
    }
    assert.equal(lyricsHits, 0, '非法参数不得进入 lyricsService');

    // 合法省略/空串/300ms
    for (const q of ['title=ok', 'title=ok&durationMs=', 'title=ok&durationMs=300']) {
      const r = await fetch(`${base}/api/media/lyrics?${q}`);
      assert.equal(r.status, 200);
    }
    assert.equal(lyricsHits, 3);

    // 关闭开关硬短路
    lyricsEnabled = false;
    const rDis = await fetch(`${base}/api/media/lyrics?title=ok`);
    assert.equal(rDis.status, 200);
    assert.equal((await rDis.json()).disabled, true);
    assert.equal(lyricsHits, 3);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// ── 6. 前端 mediaBridge.js：不可变冻结、无时间线四象限、hidden 0→1 唤醒、lyricsCacheGen、NaN 拦截 ──
await test('mediaBridge: frozen immutability, NaN/Infinity guards, binary search on estimatedPositionMs', async () => {
  const fakeWin = new EventTarget();
  const fakeDoc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  let clock = 1000;
  let statusPayload = {
    ok: true, available: true, playing: true, title: 'SongA', artist: 'ArtA', album: '',
    positionMs: 0, durationMs: 0, hasTimeline: false, appId: 'netease', appName: '网易云音乐',
    canControl: true, platform: 'darwin', updatedAt: 1000,
  };
  let lyricsPayload = {
    ok: true, disabled: false, cached: false, synced: true, instrumental: false,
    lines: [{ timeMs: 1000, text: 'L1' }, { timeMs: 5000, text: 'L2' }, { timeMs: 10000, text: 'L3' }],
    plainLyrics: 'L1\nL2\nL3', source: 'lrclib',
  };

  const bridge = createMediaBridge({
    window: fakeWin,
    document: fakeDoc,
    now: () => clock,
    fetch: async (url) => ({
      ok: true,
      status: 200,
      json: async () => (url.startsWith('/api/media/lyrics') ? lyricsPayload : statusPayload),
    }),
  });

  const api = bridge.api;
  assert.equal(api.version, 1);
  assert.equal(Object.isFrozen(api), true);
  assert.equal(Object.isFrozen(api.getState()), true);

  // 无时间线四象限状态机：播放 2000ms → 暂停 3000ms → 恢复播放 1000ms → 无曲目归零
  await api.refresh();
  clock += 2000;
  assert.equal(api.getState().estimatedPositionMs, 2000);
  assert.equal(api.getState().positionMs, 0);

  // 暂停定格
  statusPayload = { ...statusPayload, playing: false, updatedAt: clock };
  await api.refresh();
  clock += 3000;
  assert.equal(api.getState().estimatedPositionMs, 2000, '暂停 3s 后估算进度定格在 2000ms');

  // 恢复播放续算
  statusPayload = { ...statusPayload, playing: true, updatedAt: clock };
  await api.refresh();
  clock += 1000;
  assert.equal(api.getState().estimatedPositionMs, 3000, '恢复播放 1s 后续算至 3000ms');

  // 歌词深冻结 + NaN/Infinity 拦截 + 默认读 estimatedPositionMs
  const lyr = await api.getLyrics();
  assert.equal(Object.isFrozen(lyr), true);
  assert.equal(Object.isFrozen(lyr.lines), true);
  assert.equal(Object.isFrozen(lyr.lines[0]), true);

  assert.equal(api.getCurrentLyricIndex(null), -1);
  assert.equal(api.getCurrentLyricIndex(lyr.lines), 0, '当前估算 3000ms 落在 L1(1000ms)');
  assert.equal(api.setLyricOffset(NaN), 0);
  assert.equal(api.setLyricOffset(Infinity), 0);
  assert.equal(api.setLyricOffset(2500), 2500);
  assert.equal(api.getCurrentLyricIndex(lyr.lines), 1, '3000 + 2500 = 5500ms 命中 L2(5000ms)');
  assert.equal(api.setLyricOffset(99999), 30000);

  // 变为无曲目时估算进度与 lyricOffsetMs 归零
  statusPayload = { ...statusPayload, available: false, playing: false, title: '' };
  await api.refresh();
  assert.equal(api.getState().estimatedPositionMs, 0);
  assert.equal(api.getLyricOffset(), 0);
  bridge.destroy();
});

await test('mediaBridge: hidden 0->1 subscribe wakes on visible; refresh(true) still single-flight; lyricsCacheGen race', async () => {
  const fakeWin = new EventTarget();
  const fakeDoc = Object.assign(new EventTarget(), { visibilityState: 'hidden' });
  let statusFetches = 0;
  let resolveSlowLyrics;
  const intervals = [];

  const bridge = createMediaBridge({
    window: fakeWin,
    document: fakeDoc,
    setInterval: (fn, ms) => { const id = { fn, ms, cleared: false }; intervals.push(id); return id; },
    clearInterval: (id) => { if (id) id.cleared = true; },
    fetch: async (url) => {
      if (url.startsWith('/api/media/status')) {
        statusFetches++;
        await new Promise((r) => setTimeout(r, 15));
        return { ok: true, status: 200, json: async () => ({ ok: true, available: true, playing: false, title: 'T', artist: 'A', hasTimeline: false, updatedAt: Date.now() }) };
      }
      return new Promise((resolve) => {
        resolveSlowLyrics = () => resolve({
          ok: true, status: 200,
          json: async () => ({ ok: true, disabled: false, cached: false, synced: true, instrumental: false, lines: [{ timeMs: 1000, text: 'late' }], plainLyrics: null, source: 'lrclib' }),
        });
      });
    },
  });

  // hidden 态 0->1 订阅：零请求、零 interval，但已挂 visibilitychange
  const unsub = bridge.api.subscribe(() => {});
  assert.equal(statusFetches, 0);
  assert.equal(intervals.length, 0);

  // 切回 visible：立即唤醒并启动 3000ms 轮询
  fakeDoc.visibilityState = 'visible';
  fakeDoc.dispatchEvent(new Event('visibilitychange'));
  assert.equal(statusFetches, 1);
  assert.equal(intervals.length, 1);
  assert.equal(intervals[0].ms, 3000);

  // 外部试图传 refresh(true) 仍走单飞，不重发
  await Promise.all([bridge.api.refresh(), bridge.api.refresh(true)]);
  assert.equal(statusFetches, 1, 'refresh(true) 被外部忽略仍合并进在途单飞');

  // 切回 hidden 仅停定时器，再切回 visible 仍能二次唤醒
  fakeDoc.visibilityState = 'hidden';
  fakeDoc.dispatchEvent(new Event('visibilitychange'));
  assert.equal(intervals[0].cleared, true);
  fakeDoc.visibilityState = 'visible';
  fakeDoc.dispatchEvent(new Event('visibilitychange'));
  assert.equal(statusFetches, 2);

  // lyricsCacheGen 竞态：慢查询在途时关闭开关 → 旧响应不回写且返回冻结 disabled: true；后续调用零请求立即短路
  const pLyr = bridge.api.getLyrics({ title: 'RaceSong', artist: 'A' });
  fakeWin.dispatchEvent(new CustomEvent('cgui:media-lyrics', { detail: { enabled: false } }));
  resolveSlowLyrics();
  const rLyr = await pLyr;
  assert.equal(rLyr.disabled, true);
  assert.equal(Object.isFrozen(rLyr), true);
  const rAfterOff = await bridge.api.getLyrics({ title: 'RaceSong', artist: 'A' });
  assert.equal(rAfterOff.disabled, true);
  assert.equal(Object.isFrozen(rAfterOff), true);

  // disposeSubscribers 清理残留订阅并卸载监听
  bridge.disposeSubscribers();
  fakeDoc.visibilityState = 'hidden';
  fakeDoc.dispatchEvent(new Event('visibilitychange'));
  fakeDoc.visibilityState = 'visible';
  fakeDoc.dispatchEvent(new Event('visibilitychange'));
  assert.equal(statusFetches, 2, 'dispose 后切可见不再触发轮询');
  unsub();

  // installMediaBridge 属性不可写、不可配置
  const hostWin = new EventTarget();
  installMediaBridge(hostWin);
  const desc = Object.getOwnPropertyDescriptor(hostWin, '__cguiMedia');
  assert.equal(desc.writable, false);
  assert.equal(desc.configurable, false);
  assert.equal(Object.isFrozen(hostWin.__cguiMedia), true);
  bridge.destroy();
});

// ── 7. normalizeMediaStatus 字段不变量检查 ──
await test('normalizeMediaStatus enforces invariants', () => {
  const noTl = normalizeMediaStatus({ available: true, hasTimeline: false, positionMs: 5000, durationMs: 9000, title: 'a\nb', appId: 'unknown-xyz', appName: 'Bad\x07.exe' }, 'win32', 1234);
  assert.equal(noTl.positionMs, 0);
  assert.equal(noTl.durationMs, 0);
  assert.equal(noTl.title, 'a b');
  assert.equal(noTl.appId, 'other');
  assert.equal(noTl.appName, 'Bad');

  const clamped = normalizeMediaStatus({ available: true, hasTimeline: true, positionMs: 999999, durationMs: 5000, title: 't', appId: 'spotify', appName: 'Spotify' }, 'darwin', 5678);
  assert.equal(clamped.positionMs, 5000);
  assert.equal(clamped.durationMs, 5000);
});

console.log(`check-r298-media-bridge: ${passed}/${passed} passed`);
