// 跨平台系统媒体桥接 — macOS 实现（JXA NSWorkspace 精确 Bundle ID + Music/Spotify 零拉起 +
// System Events 静默回退 + 按目标隔离的 -1743 冷却 + 成对 NSSystemDefined CGEventPost 后台媒体键）。
import { execFile as nodeExecFile } from 'node:child_process';
import { existsSync as nodeExistsSync } from 'node:fs';
import { promisify } from 'node:util';
import { APP_LIST, SUPPORTED_APPS, VALID_ACTIONS, matchAppByBundleId, parseWindowTitle } from './apps.js';

const execFileAsync = promisify(nodeExecFile);
const OSA_TIMEOUT_MS = 1500;
const OSA_MAX_BUFFER = 128 * 1024;
const AUTOMATION_COOLDOWN_MS = 5 * 60 * 1000;

// 精确 Bundle ID 白名单（静态内联至 JXA，杜绝宽泛正则误判非音乐应用）
const BUNDLE_LIST_JSON = JSON.stringify(APP_LIST.flatMap((a) => a.macosBundleIds));

function buildProbeScript(skipMusic, skipSpotify, skipSysEvents) {
  return `ObjC.import('AppKit');
var ALLOWED = ${BUNDLE_LIST_JSON};
var allowedSet = {};
for (var i = 0; i < ALLOWED.length; i++) allowedSet[ALLOWED[i]] = true;
var apps = $.NSWorkspace.sharedWorkspace.runningApplications;
var running = [];
var seen = {};
for (var j = 0; j < apps.count; j++) {
  var a = apps.objectAtIndex(j);
  var bid = ObjC.unwrap(a.bundleIdentifier);
  if (bid && allowedSet[bid] && !seen[bid]) {
    seen[bid] = true;
    running.push(bid);
  }
}
function isDenied(e) {
  var s = String(e || '');
  return s.indexOf('-1743') !== -1 || /not authorized/i.test(s);
}
var res = { running: running, native: {}, thirdPartyTitle: null, thirdPartyBid: null, denied: [] };
function readNative(appName, bid, isMsDuration) {
  try {
    var app = Application(appName);
    if (!app.running()) return;
    var st = String(app.playerState() || '').toLowerCase();
    var playing = st === 'playing';
    var title = '', artist = '', album = '', posMs = 0, durMs = 0, hasTimeline = false;
    if (st === 'playing' || st === 'paused') {
      try {
        var tr = app.currentTrack;
        title = String(tr.name() || '');
        try { artist = String(tr.artist() || ''); } catch (e1) {}
        try { album = String(tr.album() || ''); } catch (e2) {}
        var rawDur = Number(tr.duration()) || 0;
        durMs = isMsDuration ? Math.round(rawDur) : Math.round(rawDur * 1000);
        var rawPos = Number(app.playerPosition()) || 0;
        posMs = Math.round(rawPos * 1000);
        hasTimeline = true;
      } catch (eTrack) {
        if (isDenied(eTrack)) throw eTrack;
      }
    }
    res.native[bid] = { playing: playing, title: title, artist: artist, album: album, positionMs: posMs, durationMs: durMs, hasTimeline: hasTimeline };
  } catch (e) {
    if (isDenied(e)) res.denied.push(appName);
  }
}
if (${!skipMusic} && seen['com.apple.Music']) readNative('Music', 'com.apple.Music', false);
if (${!skipSpotify} && seen['com.spotify.client']) readNative('Spotify', 'com.spotify.client', true);
var anyNativePlaying = (res.native['com.apple.Music'] && res.native['com.apple.Music'].playing) || (res.native['com.spotify.client'] && res.native['com.spotify.client'].playing);
if (${!skipSysEvents} && !anyNativePlaying) {
  var thirdBids = [];
  for (var k = 0; k < running.length; k++) {
    if (running[k] !== 'com.apple.Music' && running[k] !== 'com.spotify.client') thirdBids.push(running[k]);
  }
  if (thirdBids.length > 0) {
    try {
      var se = Application('System Events');
      for (var t = 0; t < thirdBids.length; t++) {
        var procs = se.applicationProcesses.whose({ bundleIdentifier: thirdBids[t] });
        if (procs.length > 0) {
          var wins = procs[0].windows();
          for (var w = 0; w < wins.length; w++) {
            var wn = String(wins[w].name() || '').trim();
            if (wn) {
              res.thirdPartyBid = thirdBids[t];
              res.thirdPartyTitle = wn;
              break;
            }
          }
        }
        if (res.thirdPartyTitle) break;
      }
    } catch (eSe) {
      if (isDenied(eSe)) res.denied.push('System Events');
    }
  }
}
JSON.stringify(res);`;
}

// 3 个布尔冷却位的 8 组完全静态常量脚本表（零外部拼接）
const PROBE_SCRIPTS = Object.freeze(
  Array.from({ length: 8 }, (_, mask) =>
    buildProbeScript(Boolean(mask & 1), Boolean(mask & 2), Boolean(mask & 4))),
);

const RUNNING_ONLY_SCRIPT = `ObjC.import('AppKit');
var ALLOWED = ${BUNDLE_LIST_JSON};
var allowedSet = {};
for (var i = 0; i < ALLOWED.length; i++) allowedSet[ALLOWED[i]] = true;
var apps = $.NSWorkspace.sharedWorkspace.runningApplications;
var running = [];
var seen = {};
for (var j = 0; j < apps.count; j++) {
  var a = apps.objectAtIndex(j);
  var bid = ObjC.unwrap(a.bundleIdentifier);
  if (bid && allowedSet[bid] && !seen[bid]) {
    seen[bid] = true;
    running.push(bid);
  }
}
JSON.stringify(running);`;

const NATIVE_ACTION_MAP = Object.freeze({
  toggle: 'playpause',
  play: 'play',
  pause: 'pause',
  next: 'nextTrack',
  prev: 'previousTrack',
});

function buildNativeControlScript(appName, method) {
  return `var app = Application('${appName}');
if (!app.running()) {
  'NOT_RUNNING';
} else {
  try {
    app.${method}();
    'OK';
  } catch (e) {
    var s = String(e || '');
    if (s.indexOf('-1743') !== -1 || /not authorized/i.test(s)) {
      'DENIED';
    } else {
      throw e;
    }
  }
}`;
}

const NATIVE_CONTROL_SCRIPTS = Object.freeze({
  Music: Object.freeze(
    Object.fromEntries(VALID_ACTIONS.map((a) => [a, buildNativeControlScript('Music', NATIVE_ACTION_MAP[a])])),
  ),
  Spotify: Object.freeze(
    Object.fromEntries(VALID_ACTIONS.map((a) => [a, buildNativeControlScript('Spotify', NATIVE_ACTION_MAP[a])])),
  ),
});

// 硬件媒体键静态常量表：toggle/play/pause 统一映射 NX_KEYTYPE_PLAY(16)，next → 17，prev → 18
const MEDIA_KEY_CODE = Object.freeze({
  toggle: 16,
  play: 16,
  pause: 16,
  next: 17,
  prev: 18,
});

function buildMediaKeyScript(keyType) {
  return `ObjC.import('AppKit');
ObjC.import('ApplicationServices');
var down = $.NSEvent.otherEventWithTypeLocationModifierFlagsTimestampWindowNumberContextSubtypeData1Data2(
  14, {x: 0, y: 0}, 0xa00, 0, 0, null, 8, (${keyType} << 16) | (0xa << 8), -1
);
var up = $.NSEvent.otherEventWithTypeLocationModifierFlagsTimestampWindowNumberContextSubtypeData1Data2(
  14, {x: 0, y: 0}, 0xb00, 0, 0, null, 8, (${keyType} << 16) | (0xb << 8), -1
);
$.CGEventPost($.kCGHIDEventTap, down.CGEvent);
$.CGEventPost($.kCGHIDEventTap, up.CGEvent);
'OK';`;
}

const MEDIA_KEY_SCRIPTS = Object.freeze(
  Object.fromEntries(VALID_ACTIONS.map((a) => [a, buildMediaKeyScript(MEDIA_KEY_CODE[a])])),
);

function isAppNotFoundErr(err) {
  const msg = `${err?.stderr || ''} ${err?.message || ''}`.toLowerCase();
  return msg.includes('unable to find application') || msg.includes('cannot find') || msg.includes('does not exist') || msg.includes('-10814');
}

function degradedRunningState(app) {
  return {
    available: true,
    playing: false,
    title: '',
    artist: '',
    album: '',
    positionMs: 0,
    durationMs: 0,
    hasTimeline: false,
    appId: app.id,
    appName: app.name,
    canControl: true,
  };
}

export function createDarwinAdapter(deps = {}) {
  const execFile = deps.execFile || execFileAsync;
  const now = deps.now || Date.now;
  const existsSync = deps.existsSync || nodeExistsSync;

  // 按目标独立隔离的 -1743 Automation 冷却截止时间（'Music' | 'Spotify' | 'System Events'）
  const automationCooldown = new Map();

  const isTargetCooling = (target) => {
    const until = automationCooldown.get(target);
    return typeof until === 'number' && now() < until;
  };
  const markTargetDenied = (target) => {
    if (target === 'Music' || target === 'Spotify' || target === 'System Events') {
      automationCooldown.set(target, now() + AUTOMATION_COOLDOWN_MS);
    }
  };

  function runJxa(script) {
    return execFile('osascript', ['-l', 'JavaScript', '-e', script], {
      timeout: OSA_TIMEOUT_MS,
      maxBuffer: OSA_MAX_BUFFER,
    });
  }

  async function listRunningBundles() {
    const { stdout } = await runJxa(RUNNING_ONLY_SCRIPT);
    const parsed = JSON.parse(String(stdout || '[]').trim() || '[]');
    return Array.isArray(parsed) ? parsed.filter((b) => Boolean(matchAppByBundleId(b))) : [];
  }

  return {
    // 供白盒单测检视按目标隔离冷却态
    _getCooldownUntil(target) {
      return automationCooldown.get(target) || 0;
    },

    async getStatus() {
      const skipMusic = isTargetCooling('Music');
      const skipSpotify = isTargetCooling('Spotify');
      const skipSysEvents = isTargetCooling('System Events');
      const mask = (skipMusic ? 1 : 0) | (skipSpotify ? 2 : 0) | (skipSysEvents ? 4 : 0);

      const { stdout } = await runJxa(PROBE_SCRIPTS[mask]);
      const raw = String(stdout || '').trim();
      if (!raw) return { available: false, canControl: false };
      let data;
      try { data = JSON.parse(raw); } catch { return { available: false, canControl: false }; }

      if (Array.isArray(data.denied)) {
        for (const t of data.denied) markTargetDenied(t);
      }

      const running = Array.isArray(data.running) ? data.running.filter((b) => Boolean(matchAppByBundleId(b))) : [];
      if (running.length === 0) {
        return { available: false, canControl: false };
      }

      // 构建每个运行中应用的候选状态，按「播放中 > 有曲目 > 首个运行中播放器」择优
      const candidates = [];
      for (const bid of running) {
        const app = matchAppByBundleId(bid);
        if (!app) continue;
        if (bid === 'com.apple.Music' || bid === 'com.spotify.client') {
          const info = data.native?.[bid];
          if (info) {
            const hasTrack = Boolean(info.title);
            const hasTimeline = Boolean(info.hasTimeline && hasTrack);
            candidates.push({
              score: info.playing ? 30 : (hasTrack ? 20 : 10),
              state: {
                available: true,
                playing: Boolean(info.playing),
                title: info.title || '',
                artist: info.artist || '',
                album: info.album || '',
                positionMs: hasTimeline ? Math.max(0, Math.round(Number(info.positionMs) || 0)) : 0,
                durationMs: hasTimeline ? Math.max(0, Math.round(Number(info.durationMs) || 0)) : 0,
                hasTimeline,
                appId: app.id,
                appName: app.name,
                canControl: true,
              },
            });
          } else {
            // 冷却期或本次被 -1743 拒绝的原生播放器：确定降级态
            candidates.push({ score: 10, state: degradedRunningState(app) });
          }
        } else {
          let title = '';
          let artist = '';
          if (data.thirdPartyBid === bid && data.thirdPartyTitle) {
            const parsed = parseWindowTitle(data.thirdPartyTitle, app.id);
            title = parsed.title;
            artist = parsed.artist;
          }
          candidates.push({
            score: title ? 15 : 5,
            state: {
              available: true,
              playing: false,
              title,
              artist,
              album: '',
              positionMs: 0,
              durationMs: 0,
              hasTimeline: false,
              appId: app.id,
              appName: app.name,
              canControl: true,
            },
          });
        }
      }

      if (candidates.length === 0) return { available: false, canControl: false };
      candidates.sort((a, b) => b.score - a.score);
      return candidates[0].state;
    },

    async control(action) {
      if (typeof action !== 'string' || !VALID_ACTIONS.includes(action)) return { executed: false, reason: 'UNAVAILABLE' };

      // 硬红线 R4：无任何白名单播放器运行时严禁发送全局媒体键（防误拉起 Apple Music）
      const running = await listRunningBundles();
      if (running.length === 0) {
        return { executed: false, reason: 'UNAVAILABLE' };
      }

      // 优先检查运行中的原生播放器（Spotify / Music），未冷却时直调其脚本字典
      const nativeTargets = [];
      if (running.includes('com.spotify.client')) nativeTargets.push({ target: 'Spotify', bid: 'com.spotify.client' });
      if (running.includes('com.apple.Music')) nativeTargets.push({ target: 'Music', bid: 'com.apple.Music' });

      const hasThirdParty = running.some((b) => b !== 'com.apple.Music' && b !== 'com.spotify.client');
      let allNativeNotRunning = nativeTargets.length > 0 && !hasThirdParty;
      let anyNativeCoolingOrDenied = false;

      for (const nt of nativeTargets) {
        if (isTargetCooling(nt.target)) {
          anyNativeCoolingOrDenied = true;
          allNativeNotRunning = false;
          continue;
        }
        const scriptMap = Object.hasOwn(NATIVE_CONTROL_SCRIPTS, nt.target) ? NATIVE_CONTROL_SCRIPTS[nt.target] : null;
        const script = scriptMap && Object.hasOwn(scriptMap, action) ? scriptMap[action] : null;
        if (!script) {
          allNativeNotRunning = false;
          continue;
        }
        const { stdout } = await runJxa(script);
        const out = String(stdout || '').trim();
        if (out === 'OK') return { executed: true };
        if (out === 'DENIED') {
          markTargetDenied(nt.target);
          anyNativeCoolingOrDenied = true;
          allNativeNotRunning = false;
          // 当前目标被拒后回退硬件媒体键（不误伤另一目标冷却）
          break;
        }
        if (out !== 'NOT_RUNNING') {
          allNativeNotRunning = false;
        }
      }

      // 瞬退 TOCTOU 防护：检测到的运行列表全部为原生播放器且全部返回 NOT_RUNNING，严禁跌落发送全局媒体键
      if (allNativeNotRunning && !anyNativeCoolingOrDenied) {
        return { executed: false, reason: 'UNAVAILABLE' };
      }

      // 第三方白名单播放器或处于 -1743 冷却期的原生播放器：成对投递后台媒体键
      if (!Object.hasOwn(MEDIA_KEY_SCRIPTS, action)) return { executed: false, reason: 'UNAVAILABLE' };
      await runJxa(MEDIA_KEY_SCRIPTS[action]);
      return { executed: true };
    },

    async openApp(app) {
      let targetApp = null;
      if (app === 'auto') {
        // 优先聚焦当前运行中的白名单播放器
        let running = [];
        try { running = await listRunningBundles(); } catch {}
        if (running.length > 0) {
          targetApp = matchAppByBundleId(running[0]);
        }
        // 否则按白名单顺序检测本机已安装应用
        if (!targetApp) {
          for (const candidate of APP_LIST) {
            if (candidate.macosAppPaths.some((p) => existsSync(p))) {
              targetApp = candidate;
              break;
            }
          }
        }
        if (!targetApp) return { opened: false, reason: 'APP_NOT_FOUND' };
      } else {
        targetApp = typeof app === 'string' && Object.hasOwn(SUPPORTED_APPS, app) ? SUPPORTED_APPS[app] : null;
        if (!targetApp) return { opened: false, reason: 'APP_NOT_FOUND' };
      }

      const bundleId = targetApp.macosBundleIds[0];
      try {
        await execFile('open', ['-b', bundleId], { timeout: OSA_TIMEOUT_MS, maxBuffer: OSA_MAX_BUFFER });
        return { opened: true, app: targetApp.id };
      } catch (errB) {
        if (errB?.killed || errB?.code === 'ETIMEDOUT') throw errB;
        try {
          await execFile('open', ['-a', targetApp.macosOpenName], { timeout: OSA_TIMEOUT_MS, maxBuffer: OSA_MAX_BUFFER });
          return { opened: true, app: targetApp.id };
        } catch (errA) {
          if (errA?.killed || errA?.code === 'ETIMEDOUT') throw errA;
          if (isAppNotFoundErr(errB) && isAppNotFoundErr(errA)) {
            return { opened: false, reason: 'APP_NOT_FOUND' };
          }
          if (isAppNotFoundErr(errA)) {
            return { opened: false, reason: 'APP_NOT_FOUND' };
          }
          throw errA;
        }
      }
    },
  };
}
