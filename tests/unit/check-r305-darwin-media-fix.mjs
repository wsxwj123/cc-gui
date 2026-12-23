#!/usr/bin/env node
// r305-darwin-media-fix 锁定白盒单测：
// 覆盖 3 项根因修复、统一 8 档排序与 tie-break、单循环首位存活锁定、空队列全禁用禁跌落硬件键、
// score=28 防首页短路、4 位独立冷却掩码、helper 路径/权限缓存/错误码及本机只读 helper 校验。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
  MACOS_CONTROL_MENU_SPEC,
  normalizeMacMenuLabel,
} from '../../server/services/media/apps.js';
import { createMediaService } from '../../server/services/media/index.js';
import {
  HELPER_ACTION_ARG,
  MENU_CONTROL_SCRIPTS,
  NATIVE_CONTROL_SCRIPTS,
  PROBE_SCRIPTS,
  computeCandidateCanControl,
  createDarwinAdapter,
  inferResourcesRoot,
  rankMediaCandidates,
  resolveDefaultHelperPath,
} from '../../server/services/media/darwin.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..', '..');

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
}

// ── 1. 声明式菜单词表与归一化纯函数 ──
await test('apps: normalizeMacMenuLabel folds whitespace and full-width slash; spec rejects false positives', () => {
  assert.equal(normalizeMacMenuLabel('  播放 ／ 暂停  '), '播放 / 暂停');
  assert.equal(normalizeMacMenuLabel('Play／Pause'), 'play/pause');
  assert.equal(normalizeMacMenuLabel('  NEXT   TRACK '), 'next track');
  assert.equal(normalizeMacMenuLabel(null), '');
  assert.equal(normalizeMacMenuLabel(undefined), '');

  const playSet = new Set(MACOS_CONTROL_MENU_SPEC.items.play);
  assert.equal(playSet.has(normalizeMacMenuLabel('播放')), true);
  assert.equal(playSet.has(normalizeMacMenuLabel('循环播放')), false, '精确匹配防「循环播放」误中');
  assert.equal(playSet.has(normalizeMacMenuLabel('随机播放')), false, '精确匹配防「随机播放」误中');
  assert.equal(playSet.has(normalizeMacMenuLabel('打开/关闭歌词')), false);
  assert.equal(Object.isFrozen(MACOS_CONTROL_MENU_SPEC), true);
  assert.equal(Object.isFrozen(MACOS_CONTROL_MENU_SPEC.menuNames), true);
  assert.equal(Object.isFrozen(MACOS_CONTROL_MENU_SPEC.items), true);
});

// ── 2. 静态脚本安全边界：16 组 4 位掩码、零 doShellScript、彻底移除失效 JXA CGEventPost ──
await test('darwin: 16 static probe scripts, frozen tables, no doShellScript, no broken JXA CGEventPost', () => {
  assert.equal(PROBE_SCRIPTS.length, 16);
  assert.equal(Object.isFrozen(PROBE_SCRIPTS), true);
  assert.equal(Object.isFrozen(MENU_CONTROL_SCRIPTS), true);
  assert.equal(Object.isFrozen(NATIVE_CONTROL_SCRIPTS), true);
  assert.equal(Object.isFrozen(HELPER_ACTION_ARG), true);

  for (const s of PROBE_SCRIPTS) {
    assert.equal(s.includes('doShellScript'), false);
    assert.equal(s.includes('CGEventPost'), false);
  }
  for (const bidMap of Object.values(MENU_CONTROL_SCRIPTS)) {
    for (const s of Object.values(bidMap)) {
      assert.equal(s.includes('doShellScript'), false);
      assert.equal(s.includes('CGEventPost'), false);
    }
  }
});

// ── 3. 统一 8 档全序矩阵与同分决胜 ──
await test('rankMediaCandidates: strict 8-tier total ordering and tie-breakers', () => {
  const probe = {
    running: [
      'com.apple.Music',        // 档位 8: stopped (score=2)
      'com.spotify.client',     // 档位 7: cooling (score=3)
      'com.soda.music',         // 档位 5: running no menu (score=5)
      'cn.kuwo.KuwoMusic',      // 档位 5: running with menu (score=5, tie-break wins)
      'com.kugou.mac',          // 档位 4: paused with title (score=15)
      'com.tencent.QQMusicMac', // 档位 3: playing no title (score=25)
      'com.netease.163music',   // 档位 2: playing with title (score=28)
    ],
    native: {
      'com.apple.Music': { state: 'stopped', playing: false, title: '' },
    },
    thirdParty: {
      'com.soda.music': { winTitles: [], menuFound: false, hasControlMenu: false, playing: null, emptyQueuePaused: false },
      'cn.kuwo.KuwoMusic': { winTitles: [], menuFound: true, hasControlMenu: true, playing: false, emptyQueuePaused: false },
      'com.kugou.mac': { winTitles: ['稻香 - 周杰伦 - 酷狗音乐'], menuFound: true, hasControlMenu: true, playing: false, emptyQueuePaused: false },
      'com.tencent.QQMusicMac': { winTitles: [], menuFound: true, hasControlMenu: true, playing: true, emptyQueuePaused: false },
      'com.netease.163music': { winTitles: ['晴天 - 周杰伦 - 网易云音乐'], menuFound: true, hasControlMenu: true, playing: true, emptyQueuePaused: false },
    },
  };

  const ranked = rankMediaCandidates(probe, { isSpotifyCooling: true });
  assert.deepEqual(
    ranked.map((c) => [c.app.id, c.score]),
    [
      ['netease', 28],
      ['qqmusic', 25],
      ['kugou', 15],
      ['kuwo', 5],
      ['soda', 5],
      ['spotify', 3],
      ['apple-music', 2],
    ],
  );

  // 档位 1 (native playing=30) > 档位 2 (thirdParty playing+title=28); 档位 6 (native paused+track=4) > 档位 7 (cooling=3) > 档位 8 (stopped=2)
  const rankedNative = rankMediaCandidates({
    running: ['com.apple.Music', 'com.spotify.client', 'com.netease.163music'],
    native: {
      'com.apple.Music': { state: 'paused', playing: false, title: '晴天', artist: '周杰伦', hasTimeline: true },
      'com.spotify.client': { state: 'playing', playing: true, title: '夜曲', artist: '周杰伦', hasTimeline: true },
    },
    thirdParty: {
      'com.netease.163music': { winTitles: ['七里香 - 周杰伦'], menuFound: true, hasControlMenu: true, playing: true },
    },
  });
  assert.deepEqual(
    rankedNative.map((c) => [c.app.id, c.score]),
    [['spotify', 30], ['netease', 28], ['apple-music', 4]],
  );

  // 同为档位 1 时 hasTrack 优先
  const rankedTie30 = rankMediaCandidates({
    running: ['com.apple.Music', 'com.spotify.client'],
    native: {
      'com.apple.Music': { state: 'playing', playing: true, title: '' },
      'com.spotify.client': { state: 'playing', playing: true, title: 'Track' },
    },
    thirdParty: {},
  });
  assert.equal(rankedTie30[0].app.id, 'spotify');
});

// ── 4. 三审重要 1：空队列全禁用菜单禁跌落硬件键 & canControl 自洽 ──
await test('audit-R3-important-1: disabled-all standard menu returns canControl:false, idempotent pause, UNAVAILABLE on non-pause without helper', async () => {
  const helperCalls = [];
  const menuCalls = [];
  const probePayload = {
    running: ['com.netease.163music'],
    native: {},
    thirdParty: {
      'com.netease.163music': {
        winTitles: [],
        menuFound: true,
        hasControlMenu: false,
        playing: false,
        emptyQueuePaused: true,
      },
    },
    denied: [],
  };

  const ranked = rankMediaCandidates(probePayload);
  assert.equal(
    computeCandidateCanControl(ranked[0], { runningThirdCount: 1, sysEventsCooling: false, sysMenuCooling: false, helperReady: true }),
    false,
    '即使 helperReady=true，标准控制菜单全禁用时 canControl 必须为 false',
  );

  const mac = createDarwinAdapter({
    helperPath: '/mock/helper',
    canExecHelper: () => true,
    checkHelperAccess: async () => true,
    execFile: async (bin, args) => {
      if (bin === '/mock/helper') {
        helperCalls.push(args);
        return { stdout: 'OK\n' };
      }
      const script = args[3] || '';
      if (script.includes('readNative')) return { stdout: JSON.stringify(probePayload) };
      menuCalls.push(script);
      return { stdout: 'ITEM_DISABLED' };
    },
  });

  const st = await mac.getStatus();
  assert.equal(st.appId, 'netease');
  assert.equal(st.playing, false);
  assert.equal(st.canControl, false);

  // pause 幂等返回成功（不点菜单、不发硬件键）
  assert.deepEqual(await mac.control('pause'), { executed: true });
  assert.equal(menuCalls.length, 0);
  assert.equal(helperCalls.length, 0);

  // play / toggle / next / prev 直接返 UNAVAILABLE，严禁跌落硬件键
  for (const act of ['play', 'toggle', 'next', 'prev']) {
    assert.deepEqual(await mac.control(act), { executed: false, reason: 'UNAVAILABLE' });
  }
  assert.equal(menuCalls.length, 0);
  assert.equal(helperCalls.length, 0, '全禁用控制菜单绝不得跌落全局硬件媒体键');
});

// ── 5. 单循环首位存活锁定、严禁越界控低分播放器、仅 NOT_RUNNING 顺延、ITEM_DISABLED 禁回退 ──
await test('control: lock top live candidate, no cross-app leak, fallthrough only on NOT_RUNNING, ITEM_DISABLED blocks helper', async () => {
  // A) 高分无菜单汽水（score=15）+ 低分有菜单网易云（score=5）→ 锁定汽水走 helper，绝不点网易云菜单
  {
    const log = [];
    const mac = createDarwinAdapter({
      helperPath: '/mock/helper',
      canExecHelper: () => true,
      checkHelperAccess: async () => true,
      execFile: async (bin, args) => {
        if (bin === '/mock/helper') { log.push(['helper', args[0]]); return { stdout: 'OK\n' }; }
        const script = args[3] || '';
        if (script.includes('readNative')) {
          return {
            stdout: JSON.stringify({
              running: ['com.soda.music', 'com.netease.163music'],
              native: {},
              thirdParty: {
                'com.soda.music': { winTitles: ['晴天 - 周杰伦'], menuFound: false, hasControlMenu: false, playing: null },
                'com.netease.163music': { winTitles: [], menuFound: true, hasControlMenu: true, playing: false },
              },
              denied: [],
            }),
          };
        }
        log.push(['menu', script]);
        return { stdout: 'OK' };
      },
    });
    assert.deepEqual(await mac.control('toggle'), { executed: true });
    assert.deepEqual(log, [['helper', 'play']], '高分无菜单锁定走 helper，严禁越界点低分网易云菜单');
  }

  // B) 首位网易云菜单返 ITEM_DISABLED（如队尾 next）→ 返 UNAVAILABLE，禁发全局键且不控低分 QQ 音乐
  {
    const log = [];
    const mac = createDarwinAdapter({
      helperPath: '/mock/helper',
      canExecHelper: () => true,
      checkHelperAccess: async () => true,
      execFile: async (bin, args) => {
        if (bin === '/mock/helper') { log.push('helper'); return { stdout: 'OK\n' }; }
        const script = args[3] || '';
        if (script.includes('readNative')) {
          return {
            stdout: JSON.stringify({
              running: ['com.netease.163music', 'com.tencent.QQMusicMac'],
              native: {},
              thirdParty: {
                'com.netease.163music': { winTitles: [], menuFound: true, hasControlMenu: true, playing: true },
                'com.tencent.QQMusicMac': { winTitles: [], menuFound: true, hasControlMenu: true, playing: false },
              },
              denied: [],
            }),
          };
        }
        log.push(script.includes('com.netease.163music') ? 'menu:netease' : 'menu:other');
        return { stdout: 'ITEM_DISABLED' };
      },
    });
    assert.deepEqual(await mac.control('next'), { executed: false, reason: 'UNAVAILABLE' });
    assert.deepEqual(log, ['menu:netease']);
  }

  // C) 首位网易云瞬退返 NOT_RUNNING → 若次位为 stopped 原生则阻断唤醒；若次位为 paused 有歌原生则顺延
  {
    const log = [];
    const macStop = createDarwinAdapter({
      helperPath: '/mock/helper',
      canExecHelper: () => true,
      checkHelperAccess: async () => true,
      execFile: async (bin, args) => {
        if (bin === '/mock/helper') { log.push('helper'); return { stdout: 'OK\n' }; }
        const script = args[3] || '';
        if (script.includes('readNative')) {
          return {
            stdout: JSON.stringify({
              running: ['com.netease.163music', 'com.apple.Music'],
              native: { 'com.apple.Music': { state: 'stopped', playing: false, title: '' } },
              thirdParty: { 'com.netease.163music': { winTitles: [], menuFound: true, hasControlMenu: true, playing: true } },
              denied: [],
            }),
          };
        }
        log.push('menu:netease');
        return { stdout: 'NOT_RUNNING' };
      },
    });
    assert.deepEqual(await macStop.control('toggle'), { executed: false, reason: 'UNAVAILABLE' });
    assert.deepEqual(log, ['menu:netease']);

    const log2 = [];
    const macPaused = createDarwinAdapter({
      helperPath: '/mock/helper',
      canExecHelper: () => true,
      checkHelperAccess: async () => true,
      execFile: async (bin, args) => {
        if (bin === '/mock/helper') { log2.push('helper'); return { stdout: 'OK\n' }; }
        const script = args[3] || '';
        if (script.includes('readNative')) {
          return {
            stdout: JSON.stringify({
              running: ['com.netease.163music', 'com.apple.Music'],
              native: { 'com.apple.Music': { state: 'paused', playing: false, title: '晴天' } },
              thirdParty: { 'com.netease.163music': { winTitles: [], menuFound: true, hasControlMenu: true, playing: true } },
              denied: [],
            }),
          };
        }
        if (script.includes('com.netease.163music')) { log2.push('menu:netease'); return { stdout: 'NOT_RUNNING' }; }
        if (script.includes("Application('Music')")) { log2.push('native:Music'); return { stdout: 'OK' }; }
        return { stdout: 'OK' };
      },
    });
    assert.deepEqual(await macPaused.control('play'), { executed: true });
    assert.deepEqual(log2, ['menu:netease', 'native:Music']);
  }

  // D) 缓存窗口内高分候选瞬退仅剩 stopped 原生 → 阻断唤醒
  {
    let clock = 10_000;
    let phase = 1;
    let helperSent = 0;
    const mac = createDarwinAdapter({
      now: () => clock,
      helperPath: '/mock/helper',
      canExecHelper: () => true,
      checkHelperAccess: async () => true,
      execFile: async (bin, args) => {
        if (bin === '/mock/helper') { helperSent += 1; return { stdout: 'OK\n' }; }
        if (phase === 1) {
          return {
            stdout: JSON.stringify({
              running: ['com.netease.163music', 'com.apple.Music'],
              native: { 'com.apple.Music': { state: 'stopped', playing: false, title: '' } },
              thirdParty: { 'com.netease.163music': { winTitles: [], menuFound: true, hasControlMenu: true, playing: true } },
              denied: [],
            }),
          };
        }
        return {
          stdout: JSON.stringify({
            running: ['com.apple.Music'],
            native: { 'com.apple.Music': { state: 'stopped', playing: false, title: '' } },
            thirdParty: {},
            denied: [],
          }),
        };
      },
    });
    const st1 = await mac.getStatus();
    assert.equal(st1.appId, 'netease');
    phase = 2;
    clock += 200; // 仍在 800ms 缓存窗口内
    assert.deepEqual(await mac.control('toggle'), { executed: false, reason: 'UNAVAILABLE' });
    assert.equal(helperSent, 0);
  }
});

// ── 6. 三审建议 1：score=28 短路防纯首页窗口误判 & 同名多顶层菜单遍历 & 分隔线过滤 ──
await test('audit-R3-suggestion-1: JXA probe does not short-circuit on homepage window titles, traverses duplicate top menus, skips separators', () => {
  // 在纯内存 vm 沙箱中执行真实 PROBE_SCRIPTS[0] 检验短路与菜单遍历逻辑
  function runProbeInVm({ apps, seProcesses }) {
    const inspectedBids = [];
    const ctx = {
      ObjC: {
        import() {},
        unwrap(v) { return v; },
      },
      $: {
        NSWorkspace: {
          sharedWorkspace: {
            runningApplications: {
              count: apps.length,
              objectAtIndex(i) { return { bundleIdentifier: apps[i] }; },
            },
          },
        },
      },
      Application(name) {
        if (name !== 'System Events') return { running: () => false };
        return {
          applicationProcesses: {
            whose({ bundleIdentifier }) {
              inspectedBids.push(bundleIdentifier);
              const spec = seProcesses[bundleIdentifier];
              if (!spec) return [];
              return [{
                windows: { name: () => spec.windows },
                menuBars: spec.menuBars ? [{
                  menuBarItems: Object.assign(
                    spec.menuBars.map((m) => ({
                      menus: [{
                        menuItems: {
                          name: () => m.items.map((x) => x.name),
                          enabled: () => m.items.map((x) => x.enabled),
                        },
                      }],
                    })),
                    { name: () => spec.menuBars.map((m) => m.name) },
                  ),
                }] : [],
              }];
            },
          },
        };
      },
    };
    const out = vm.runInNewContext(PROBE_SCRIPTS[0], ctx);
    return { parsed: JSON.parse(out), inspectedBids };
  }

  // 1) 第 1 个第三方在播但窗口只是首页标题「发现音乐 - 网易云音乐」→ 不得触发 score=28 提前短路，继续扫描第 2 个第三方！
  const rHomepage = runProbeInVm({
    apps: ['com.netease.163music', 'com.tencent.QQMusicMac'],
    seProcesses: {
      'com.netease.163music': {
        windows: ['发现音乐 - 网易云音乐'],
        menuBars: [
          // 同名第 1 个「播放」菜单不含控制词表项（如全是「循环播放」），第 2 个「播放」才含真实控制项 + 分隔线 null
          { name: '播放', items: [{ name: '循环播放', enabled: true }, { name: null, enabled: false }] },
          { name: '播放', items: [{ name: null, enabled: false }, { name: '暂停', enabled: true }, { name: '下一首', enabled: true }] },
        ],
      },
      'com.tencent.QQMusicMac': {
        windows: ['晴天 - 周杰伦 - QQ音乐'],
        menuBars: [{ name: 'Controls', items: [{ name: 'Pause', enabled: true }] }],
      },
    },
  });
  assert.deepEqual(rHomepage.inspectedBids, ['com.netease.163music', 'com.tencent.QQMusicMac'], '纯首页窗口标题不得误触发提前短路');
  assert.equal(rHomepage.parsed.thirdParty['com.netease.163music'].playing, true, '同名第二个菜单命中暂停项');
  assert.equal(rHomepage.parsed.thirdParty['com.tencent.QQMusicMac'].playing, true);

  // 2) 第 1 个第三方在播且窗口带真实曲目分隔符「晴天 - 周杰伦 - 网易云音乐」→ 正常提前短路跳过后续第三方
  const rTrack = runProbeInVm({
    apps: ['com.netease.163music', 'com.tencent.QQMusicMac'],
    seProcesses: {
      'com.netease.163music': {
        windows: ['晴天 - 周杰伦 - 网易云音乐'],
        menuBars: [{ name: '控制', items: [{ name: '暂停', enabled: true }] }],
      },
      'com.tencent.QQMusicMac': {
        windows: ['稻香 - 周杰伦'],
        menuBars: [{ name: '控制', items: [{ name: '播放', enabled: true }] }],
      },
    },
  });
  assert.deepEqual(rTrack.inspectedBids, ['com.netease.163music'], '真实曲目标题+在播应提前短路');
});

// ── 7. 4 位独立冷却掩码与 System Events Menu 独立隔离 ──
await test('cooldown: 4-bit independent masks preserve NSWorkspace running and window titles when only menu is denied', async () => {
  let clock = 100_000;
  const scriptsSeen = [];
  const mac = createDarwinAdapter({
    now: () => clock,
    helperPath: null,
    execFile: async (_bin, args) => {
      scriptsSeen.push(args[3]);
      return {
        stdout: JSON.stringify({
          running: ['com.netease.163music'],
          native: {},
          thirdParty: {
            'com.netease.163music': { winTitles: ['晴天 - 周杰伦'], menuFound: false, hasControlMenu: false, playing: null },
          },
          denied: scriptsSeen.length === 1 ? ['System Events Menu'] : [],
        }),
      };
    },
  });

  const s1 = await mac.getStatus();
  assert.equal(s1.appId, 'netease');
  assert.equal(s1.title, '晴天');
  assert.equal(s1.artist, '周杰伦');
  assert.equal(s1.canControl, false);
  assert.ok(mac._getCooldownUntil('System Events Menu') > clock);
  assert.equal(mac._getCooldownUntil('System Events'), 0, 'System Events 自动化冷却不受 Menu 冷却波及');
  assert.equal(mac._getCooldownUntil('Music'), 0);
  assert.equal(mac._getCooldownUntil('Spotify'), 0);

  // 第 2 次应使用 mask=8（bit 3 置位：skipSysMenu=true，但 skipSysEvents=false 仍读窗口标题）
  await mac.getStatus();
  assert.equal(scriptsSeen[1], PROBE_SCRIPTS[8]);
});

// ── 8. Helper 路径解析、CGUI_MEDIA_KEY_HELPER_PATH 空串禁用、权限缓存 15s/5s + refresh=1 破缓存、退出码 1..5 ──
await test('helper: env empty disables fallback, Tauri Resources before repo, 15s/5s cache + refresh=1, exit codes 1..5 -> UNAVAILABLE', async () => {
  // 空串显式禁用，绝不回退默认路径
  assert.equal(
    resolveDefaultHelperPath({
      env: { CGUI_MEDIA_KEY_HELPER_PATH: '' },
      existsSync: () => true,
      resourcesDir: '/App/Contents/Resources',
      repoRoot: '/repo',
    }),
    null,
  );
  // 非空 env 覆盖
  assert.equal(
    resolveDefaultHelperPath({
      env: { CGUI_MEDIA_KEY_HELPER_PATH: '/custom/media-key' },
      existsSync: () => false,
    }),
    '/custom/media-key',
  );
  // 打包态 Resources 优先于仓库 vendor
  assert.equal(
    resolveDefaultHelperPath({
      env: {},
      existsSync: (p) => p === '/App/Contents/Resources/darwin-media-key' || p.endsWith('vendor/darwin-media-key/darwin-media-key'),
      resourcesDir: '/App/Contents/Resources',
      repoRoot: '/repo',
    }),
    '/App/Contents/Resources/darwin-media-key',
  );
  // 从 _up_/server/services/media 推断 Resources 根
  assert.equal(
    inferResourcesRoot('/Applications/CC-GUI.app/Contents/Resources/_up_/server/services/media'),
    '/Applications/CC-GUI.app/Contents/Resources',
  );

  // 权限缓存 15s（有权）/ 5s（无权）+ index.js 透传 { refresh: true } 破缓存 + 走 deps.execFile & deps.now
  let clock = 500_000;
  let accessChecks = 0;
  let grantAccess = false;
  let helperExitCode = 0;
  let helperStdout = 'OK\n';

  const mac = createDarwinAdapter({
    now: () => clock,
    helperPath: '/mock/darwin-media-key',
    canExecHelper: () => true,
    execFile: async (bin, args) => {
      if (bin === '/mock/darwin-media-key') {
        if (args[0] === '--check-access') {
          accessChecks += 1;
          if (!grantAccess) throw Object.assign(new Error('denied'), { code: 5 });
          return { stdout: 'ACCESS_OK\n' };
        }
        if (helperExitCode !== 0) {
          throw Object.assign(new Error(`exit ${helperExitCode}`), { code: helperExitCode });
        }
        return { stdout: helperStdout };
      }
      return {
        stdout: JSON.stringify({
          running: ['com.soda.music'],
          native: {},
          thirdParty: { 'com.soda.music': { winTitles: [], menuFound: false, hasControlMenu: false, playing: null } },
          denied: [],
        }),
      };
    },
  });

  const svc = createMediaService({ platform: 'darwin', adapter: mac, now: () => clock });

  // 首次无权：写入 5s 缓存
  const r1 = await svc.getStatus();
  assert.equal(r1.canControl, false);
  assert.equal(accessChecks, 1);

  // 4s 后未过期（800ms status 缓存已过期，但 5s 无权缓存命中）
  clock += 4000;
  grantAccess = true;
  const r2 = await svc.getStatus({ refresh: false });
  assert.equal(r2.canControl, false);
  assert.equal(accessChecks, 1, '5s 无权缓存期内普通 status 不重查 --check-access');

  // 主动 refresh=1（超过 200ms 保护期）立即破权限缓存，写入 15s 有权缓存
  clock += 300;
  const r3 = await svc.getStatus({ refresh: true });
  assert.equal(r3.canControl, true, '?refresh=1 必须透传并破掉 helper 权限缓存');
  assert.equal(accessChecks, 2);

  // 14s 后仍在 15s 有权缓存内
  clock += 14_000;
  grantAccess = false;
  const r4 = await svc.getStatus({ refresh: false });
  assert.equal(r4.canControl, true);
  assert.equal(accessChecks, 2, '15s 有权缓存期内不重查 --check-access');

  // 退出码 1/2/3/4/5 与非 OK stdout 均返回 UNAVAILABLE（不抛 502），退出码 5 回写无权缓存
  for (const code of [1, 2, 3, 4, 5]) {
    clock += 300;
    helperExitCode = code;
    const ctrl = await svc.control('next');
    assert.equal(ctrl.status, 200, `helper exit ${code} 应返 200 UNAVAILABLE 而非 502`);
    assert.equal(ctrl.body.code, 'MEDIA_UNAVAILABLE');
    assert.equal(ctrl.body.executed, false);
  }
  assert.equal(mac._getHelperAccessCache()?.allowed, false, '退出码 5 应回写无权缓存');

  // 退出码 0 但 stdout 非 OK 同样返 UNAVAILABLE
  clock += 300;
  helperExitCode = 0;
  helperStdout = 'UNEXPECTED\n';
  const badOut = await svc.control('next');
  assert.equal(badOut.status, 200);
  assert.equal(badOut.body.code, 'MEDIA_UNAVAILABLE');
});

// ── 9. macOS 本机预编译 helper 只读自检（绝不发 play/next/prev） ──
await test('darwin-media-key binary: read-only --self-test, --check-access, invalid-arg verification on macOS', () => {
  if (process.platform !== 'darwin') return;
  const binPath = join(REPO_ROOT, 'vendor', 'darwin-media-key', 'darwin-media-key');
  assert.equal(existsSync(binPath), true, 'macOS 应先运行 npm run build:media-key 生成产物');

  const st = spawnSync(binPath, ['--self-test'], { encoding: 'utf8', timeout: 5000 });
  assert.equal(st.status, 0, `stderr=${st.stderr}`);
  assert.equal(String(st.stdout || '').trim(), 'SELFTEST_OK');

  const ca = spawnSync(binPath, ['--check-access'], { encoding: 'utf8', timeout: 5000 });
  assert.ok(
    (ca.status === 0 && String(ca.stdout || '').trim() === 'ACCESS_OK')
    || (ca.status === 5 && String(ca.stderr || '').includes('ERR:NO_POST_EVENT_ACCESS')),
    `unexpected --check-access result: exit=${ca.status} stdout=${ca.stdout} stderr=${ca.stderr}`,
  );

  const bad = spawnSync(binPath, ['--not-a-valid-arg'], { encoding: 'utf8', timeout: 5000 });
  assert.equal(bad.status, 1);
  assert.ok(String(bad.stderr || '').includes('ERR:INVALID_ARG'));
});

console.log(`check-r305-darwin-media-fix: ${passed}/${passed} passed`);
