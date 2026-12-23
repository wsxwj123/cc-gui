// 跨平台系统媒体桥接 — macOS 实现：
// 1) NSWorkspace 进程内只读精确白名单采集（永不受冷却影响）；
// 2) 原生 Music/Spotify 零拉起 AppleEvent 探测与按目标隔离的 4 位冷却掩码；
// 3) 第三方播放器声明式菜单栏优先通道（批量 AppleEvent 读取 + 950ms 软截断 + score=28 防误判短路）；
// 4) 统一 8 档排序纯函数 + 单循环首位存活锁定控制路由 + 空队列全禁用禁跌落硬件键；
// 5) 原生 Objective-C 媒体键回退 helper（CGPreflightPostEventAccess 校验 + 短 TTL 权限缓存）。
import { execFile as nodeExecFile } from 'node:child_process';
import {
  accessSync as nodeAccessSync,
  constants as fsConstants,
  existsSync as nodeExistsSync,
  statSync as nodeStatSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  APP_LIST,
  MACOS_CONTROL_MENU_SPEC,
  SUPPORTED_APPS,
  VALID_ACTIONS,
  matchAppByBundleId,
  parseWindowTitle,
} from './apps.js';

const execFileAsync = promisify(nodeExecFile);
const OSA_TIMEOUT_MS = 1500;
const OSA_MAX_BUFFER = 128 * 1024;
const AUTOMATION_COOLDOWN_MS = 5 * 60 * 1000;
const HELPER_ACCESS_GRANTED_TTL_MS = 15_000;
const HELPER_ACCESS_DENIED_TTL_MS = 5_000;
const TRANSIENT_EXIT_GUARD_MS = 800;

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(MODULE_DIR, '..', '..', '..');

const NATIVE_BUNDLES = Object.freeze({
  'com.apple.Music': 'Music',
  'com.spotify.client': 'Spotify',
});

const COOLDOWN_TARGETS = new Set(['Music', 'Spotify', 'System Events', 'System Events Menu']);

// 精确 Bundle ID 白名单（静态内联至 JXA，杜绝宽泛正则误判非音乐应用）
const BUNDLE_LIST_JSON = JSON.stringify(APP_LIST.flatMap((a) => a.macosBundleIds));

const THIRD_PARTY_BUNDLES = Object.freeze(
  APP_LIST.flatMap((a) => a.macosBundleIds).filter((bid) => !Object.hasOwn(NATIVE_BUNDLES, bid)),
);

// 每个第三方应用的纯应用名黑名单（小写去重），用于 JXA 内 score=28 短路防首页误判
const APP_SUFFIX_LISTS = {};
for (const app of APP_LIST) {
  const names = new Set(
    [...app.titleSuffixes, app.name, app.macosOpenName]
      .filter((s) => typeof s === 'string' && s.trim())
      .map((s) => s.trim().toLowerCase()),
  );
  const arr = [...names];
  for (const bid of app.macosBundleIds) {
    if (!Object.hasOwn(NATIVE_BUNDLES, bid)) {
      APP_SUFFIX_LISTS[bid] = arr;
    }
  }
}
const APP_SUFFIX_LISTS_JSON = JSON.stringify(APP_SUFFIX_LISTS);

const MENU_NAMES_JSON = JSON.stringify(MACOS_CONTROL_MENU_SPEC.menuNames);
const MENU_ITEMS_JSON = JSON.stringify(MACOS_CONTROL_MENU_SPEC.items);

// 静态映射：第三方控制动作 → 原生 darwin-media-key 参数
export const HELPER_ACTION_ARG = Object.freeze({
  toggle: 'play',
  play: 'play',
  pause: 'play',
  next: 'next',
  prev: 'prev',
});

const JXA_MENU_HELPERS = `
function isAutomationDenied(e) {
  var s = String(e || '');
  return s.indexOf('-1743') !== -1 || /not authorized/i.test(s) || s.indexOf('不允许发送 Apple 事件') !== -1;
}
function isMenuAccessDenied(e) {
  var s = String(e || '');
  return s.indexOf('-25211') !== -1
    || s.indexOf('-1719') !== -1
    || /assistive access/i.test(s)
    || /not allowed to send keystrokes/i.test(s)
    || s.indexOf('不允许辅助访问') !== -1
    || s.indexOf('不允许发送按键') !== -1;
}
function normalizeLabel(raw) {
  return String(raw || '').replace(/\\uFF0F/g, '/').replace(/\\s+/g, ' ').trim().toLowerCase();
}
function makeSet(arr) {
  var o = Object.create(null);
  for (var i = 0; i < arr.length; i++) o[arr[i]] = true;
  return o;
}
var MENU_NAME_SET = makeSet(${MENU_NAMES_JSON});
var RAW_MENU_ITEMS = ${MENU_ITEMS_JSON};
var ITEM_SETS = {
  pause: makeSet(RAW_MENU_ITEMS.pause),
  play: makeSet(RAW_MENU_ITEMS.play),
  toggle: makeSet(RAW_MENU_ITEMS.toggle),
  next: makeSet(RAW_MENU_ITEMS.next),
  prev: makeSet(RAW_MENU_ITEMS.prev)
};
`;

function buildProbeScript(skipMusic, skipSpotify, skipSysEvents, skipSysMenu) {
  return `ObjC.import('AppKit');
var ALLOWED = ${BUNDLE_LIST_JSON};
var allowedSet = Object.create(null);
for (var i = 0; i < ALLOWED.length; i++) allowedSet[ALLOWED[i]] = true;
var apps = $.NSWorkspace.sharedWorkspace.runningApplications;
var running = [];
var seen = Object.create(null);
for (var j = 0; j < apps.count; j++) {
  var a = apps.objectAtIndex(j);
  var bid = ObjC.unwrap(a.bundleIdentifier);
  if (bid && allowedSet[bid] && !seen[bid]) {
    seen[bid] = true;
    running.push(bid);
  }
}
${JXA_MENU_HELPERS}
var APP_SUFFIX_LISTS = ${APP_SUFFIX_LISTS_JSON};
function isLikelyTrackTitle(rawTitle, bid) {
  var s = String(rawTitle || '').replace(/[\\r\\n]+/g, ' ').trim();
  if (!s) return false;
  var suffixes = APP_SUFFIX_LISTS[bid] || [];
  var low = s.toLowerCase();
  for (var i = 0; i < suffixes.length; i++) {
    if (low === suffixes[i]) return false;
  }
  var body = s;
  var seps = [' - ', ' — ', ' – '];
  for (var j = 0; j < suffixes.length; j++) {
    var suf = suffixes[j];
    var bodyLow = body.toLowerCase();
    var stripped = false;
    for (var sp = 0; sp < seps.length; sp++) {
      var tail = seps[sp] + suf;
      if (bodyLow.length > tail.length && bodyLow.slice(-tail.length) === tail) {
        body = body.slice(0, body.length - tail.length).trim();
        stripped = true;
        break;
      }
      var head = suf + seps[sp];
      if (bodyLow.length > head.length && bodyLow.slice(0, head.length) === head) {
        body = body.slice(head.length).trim();
        stripped = true;
        break;
      }
    }
    if (stripped) break;
  }
  if (!body) return false;
  var bodyLowAfter = body.toLowerCase();
  for (var k = 0; k < suffixes.length; k++) {
    if (bodyLowAfter === suffixes[k]) return false;
  }
  return /\\S\\s*(?:-|—|–)\\s*\\S/.test(body);
}
var res = { running: running, native: {}, thirdParty: {}, denied: [] };
var deniedSet = Object.create(null);
function recordDenied(name) {
  if (!deniedSet[name]) {
    deniedSet[name] = true;
    res.denied.push(name);
  }
}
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
        if (isAutomationDenied(eTrack)) throw eTrack;
      }
    }
    res.native[bid] = { state: st, playing: playing, title: title, artist: artist, album: album, positionMs: posMs, durationMs: durMs, hasTimeline: hasTimeline };
  } catch (e) {
    if (isAutomationDenied(e)) recordDenied(appName);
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
    var se = null;
    try {
      se = Application('System Events');
    } catch (eInit) {
      if (isAutomationDenied(eInit)) recordDenied('System Events');
    }
    if (se) {
      var menuDenied = ${skipSysMenu};
      var seDenied = false;
      var t0 = Date.now();
      for (var t = 0; t < thirdBids.length; t++) {
        if (seDenied) break;
        if (Date.now() - t0 > 950) break;
        var tBid = thirdBids[t];
        var proc = null;
        try {
          var procs = se.applicationProcesses.whose({ bundleIdentifier: tBid });
          if (!procs || procs.length === 0) continue;
          proc = procs[0];
        } catch (eProc) {
          if (isAutomationDenied(eProc)) {
            recordDenied('System Events');
            seDenied = true;
          }
          continue;
        }
        var tp = { winTitles: [], menuFound: false, hasControlMenu: false, playing: null, emptyQueuePaused: false };
        var hasLikelyTrackTitle = false;
        try {
          var wNames = proc.windows.name();
          if (wNames && wNames.length) {
            for (var w = 0; w < wNames.length && tp.winTitles.length < 5; w++) {
              var wn = typeof wNames[w] === 'string' ? wNames[w].trim() : '';
              if (wn) {
                tp.winTitles.push(wn);
                if (!hasLikelyTrackTitle && isLikelyTrackTitle(wn, tBid)) {
                  hasLikelyTrackTitle = true;
                }
              }
            }
          }
        } catch (eWin) {
          if (isAutomationDenied(eWin)) {
            recordDenied('System Events');
            seDenied = true;
          } else if (isMenuAccessDenied(eWin)) {
            if (!${skipSysMenu}) recordDenied('System Events Menu');
            menuDenied = true;
          }
        }
        if (seDenied) break;
        if (!menuDenied) {
          try {
            var mbs = proc.menuBars;
            if (mbs && mbs.length > 0) {
              var mb = mbs[0];
              var mbNames = mb.menuBarItems.name();
              if (mbNames && mbNames.length) {
                for (var mIdx = 0; mIdx < mbNames.length; mIdx++) {
                  var mbRaw = mbNames[mIdx];
                  if (typeof mbRaw !== 'string' || !mbRaw) continue;
                  if (!MENU_NAME_SET[normalizeLabel(mbRaw)]) continue;
                  var subMenus = mb.menuBarItems[mIdx].menus;
                  if (!subMenus || subMenus.length === 0) continue;
                  var itemsRef = subMenus[0].menuItems;
                  var itemNames = itemsRef.name();
                  var itemEnabled = itemsRef.enabled();
                  if (!itemNames || !itemNames.length) continue;
                  var pauseFound = false, pauseEnabled = false;
                  var playFound = false, playEnabled = false;
                  var toggleFound = false, toggleEnabled = false;
                  var nextFound = false, nextEnabled = false;
                  var prevFound = false, prevEnabled = false;
                  for (var ii = 0; ii < itemNames.length; ii++) {
                    var rawItem = itemNames[ii];
                    if (typeof rawItem !== 'string' || !rawItem) continue;
                    var lbl = normalizeLabel(rawItem);
                    var en = Boolean(itemEnabled && itemEnabled[ii] === true);
                    if (ITEM_SETS.pause[lbl]) { pauseFound = true; if (en) pauseEnabled = true; }
                    else if (ITEM_SETS.play[lbl]) { playFound = true; if (en) playEnabled = true; }
                    else if (ITEM_SETS.toggle[lbl]) { toggleFound = true; if (en) toggleEnabled = true; }
                    else if (ITEM_SETS.next[lbl]) { nextFound = true; if (en) nextEnabled = true; }
                    else if (ITEM_SETS.prev[lbl]) { prevFound = true; if (en) prevEnabled = true; }
                  }
                  if (pauseFound || playFound || toggleFound || nextFound || prevFound) {
                    tp.menuFound = true;
                    tp.hasControlMenu = Boolean(pauseEnabled || playEnabled || toggleEnabled || nextEnabled || prevEnabled);
                    if (pauseFound && !playFound) {
                      tp.playing = pauseEnabled ? true : null;
                    } else if (playFound && !pauseFound) {
                      tp.playing = false;
                      if (!playEnabled) tp.emptyQueuePaused = true;
                    } else if (pauseFound && playFound) {
                      if (pauseEnabled && !playEnabled) tp.playing = true;
                      else if (playEnabled && !pauseEnabled) tp.playing = false;
                      else {
                        tp.playing = null;
                        if (!pauseEnabled && !playEnabled) tp.emptyQueuePaused = true;
                      }
                    } else {
                      tp.playing = null;
                    }
                    break;
                  }
                }
              }
            }
          } catch (eMenu) {
            if (isAutomationDenied(eMenu)) {
              recordDenied('System Events');
              seDenied = true;
            } else if (isMenuAccessDenied(eMenu)) {
              recordDenied('System Events Menu');
              menuDenied = true;
            }
          }
        }
        res.thirdParty[tBid] = tp;
        if (seDenied) break;
        if (tp.playing === true && hasLikelyTrackTitle) break;
      }
    }
  }
}
JSON.stringify(res);`;
}

// 4 个独立冷却位的 16 组完全静态常量脚本表（零外部拼接）
export const PROBE_SCRIPTS = Object.freeze(
  Array.from({ length: 16 }, (_, mask) =>
    buildProbeScript(
      Boolean(mask & 1),
      Boolean(mask & 2),
      Boolean(mask & 4),
      Boolean(mask & 8),
    )),
);

const RUNNING_ONLY_SCRIPT = `ObjC.import('AppKit');
var ALLOWED = ${BUNDLE_LIST_JSON};
var allowedSet = Object.create(null);
for (var i = 0; i < ALLOWED.length; i++) allowedSet[ALLOWED[i]] = true;
var apps = $.NSWorkspace.sharedWorkspace.runningApplications;
var running = [];
var seen = Object.create(null);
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
    if (s.indexOf('-1743') !== -1 || /not authorized/i.test(s) || s.indexOf('不允许发送 Apple 事件') !== -1) {
      'DENIED';
    } else {
      throw e;
    }
  }
}`;
}

export const NATIVE_CONTROL_SCRIPTS = Object.freeze({
  Music: Object.freeze(
    Object.fromEntries(VALID_ACTIONS.map((a) => [a, buildNativeControlScript('Music', NATIVE_ACTION_MAP[a])])),
  ),
  Spotify: Object.freeze(
    Object.fromEntries(VALID_ACTIONS.map((a) => [a, buildNativeControlScript('Spotify', NATIVE_ACTION_MAP[a])])),
  ),
});

function buildMenuControlScript(bundleId, action) {
  const bidLit = JSON.stringify(bundleId);
  const actLit = JSON.stringify(action);
  return `ObjC.import('AppKit');
var TARGET_BID = ${bidLit};
var ACTION = ${actLit};
function isAppRunning() {
  var apps = $.NSWorkspace.sharedWorkspace.runningApplications;
  for (var i = 0; i < apps.count; i++) {
    if (ObjC.unwrap(apps.objectAtIndex(i).bundleIdentifier) === TARGET_BID) return true;
  }
  return false;
}
${JXA_MENU_HELPERS}
(function () {
  if (!isAppRunning()) return 'NOT_RUNNING';
  try {
    var se = Application('System Events');
    var procs = se.applicationProcesses.whose({ bundleIdentifier: TARGET_BID });
    if (!procs || procs.length === 0) return 'NOT_RUNNING';
    var proc = procs[0];
    var mbs = proc.menuBars;
    if (!mbs || mbs.length === 0) return 'NO_MENU';
    var mb = mbs[0];
    var mbNames = mb.menuBarItems.name();
    if (!mbNames || !mbNames.length) return 'NO_MENU';
    for (var mIdx = 0; mIdx < mbNames.length; mIdx++) {
      var mbRaw = mbNames[mIdx];
      if (typeof mbRaw !== 'string' || !mbRaw) continue;
      if (!MENU_NAME_SET[normalizeLabel(mbRaw)]) continue;
      var subMenus = mb.menuBarItems[mIdx].menus;
      if (!subMenus || subMenus.length === 0) continue;
      var itemsRef = subMenus[0].menuItems;
      var itemNames = itemsRef.name();
      var itemEnabled = itemsRef.enabled();
      if (!itemNames || !itemNames.length) continue;
      var pauseFound = false, pauseEnabled = false, pauseEnabledIdx = -1;
      var playFound = false, playEnabled = false, playEnabledIdx = -1;
      var toggleFound = false, toggleEnabledIdx = -1;
      var nextFound = false, nextEnabledIdx = -1;
      var prevFound = false, prevEnabledIdx = -1;
      for (var ii = 0; ii < itemNames.length; ii++) {
        var rawItem = itemNames[ii];
        if (typeof rawItem !== 'string' || !rawItem) continue;
        var lbl = normalizeLabel(rawItem);
        var en = Boolean(itemEnabled && itemEnabled[ii] === true);
        if (ITEM_SETS.pause[lbl]) {
          pauseFound = true;
          if (en) { pauseEnabled = true; if (pauseEnabledIdx === -1) pauseEnabledIdx = ii; }
        } else if (ITEM_SETS.play[lbl]) {
          playFound = true;
          if (en) { playEnabled = true; if (playEnabledIdx === -1) playEnabledIdx = ii; }
        } else if (ITEM_SETS.toggle[lbl]) {
          toggleFound = true;
          if (en && toggleEnabledIdx === -1) toggleEnabledIdx = ii;
        } else if (ITEM_SETS.next[lbl]) {
          nextFound = true;
          if (en && nextEnabledIdx === -1) nextEnabledIdx = ii;
        } else if (ITEM_SETS.prev[lbl]) {
          prevFound = true;
          if (en && prevEnabledIdx === -1) prevEnabledIdx = ii;
        }
      }
      if (!(pauseFound || playFound || toggleFound || nextFound || prevFound)) continue;
      if (ACTION === 'play') {
        var isPlaying = (pauseFound && !playFound && pauseEnabled) || (pauseFound && playFound && pauseEnabled && !playEnabled);
        if (isPlaying) return 'OK_IDEMPOTENT';
        if (playEnabledIdx !== -1) { itemsRef[playEnabledIdx].click(); return 'OK'; }
        if (playFound && toggleEnabledIdx === -1) return 'ITEM_DISABLED';
        if (toggleEnabledIdx !== -1) { itemsRef[toggleEnabledIdx].click(); return 'OK'; }
        if (toggleFound) return 'ITEM_DISABLED';
        return 'NO_ITEM';
      }
      if (ACTION === 'pause') {
        var isNotPlaying = (playFound && !pauseFound) || (playFound && pauseFound && !pauseEnabled);
        if (isNotPlaying) return 'OK_IDEMPOTENT';
        if (pauseEnabledIdx !== -1) { itemsRef[pauseEnabledIdx].click(); return 'OK'; }
        if (toggleEnabledIdx !== -1) { itemsRef[toggleEnabledIdx].click(); return 'OK'; }
        if (pauseFound || toggleFound) return 'ITEM_DISABLED';
        return 'NO_ITEM';
      }
      if (ACTION === 'toggle') {
        if (pauseEnabledIdx !== -1) { itemsRef[pauseEnabledIdx].click(); return 'OK'; }
        if (playEnabledIdx !== -1) { itemsRef[playEnabledIdx].click(); return 'OK'; }
        if (toggleEnabledIdx !== -1) { itemsRef[toggleEnabledIdx].click(); return 'OK'; }
        if (pauseFound || playFound || toggleFound) return 'ITEM_DISABLED';
        return 'NO_ITEM';
      }
      if (ACTION === 'next') {
        if (nextEnabledIdx !== -1) { itemsRef[nextEnabledIdx].click(); return 'OK'; }
        if (nextFound) return 'ITEM_DISABLED';
        return 'NO_ITEM';
      }
      if (ACTION === 'prev') {
        if (prevEnabledIdx !== -1) { itemsRef[prevEnabledIdx].click(); return 'OK'; }
        if (prevFound) return 'ITEM_DISABLED';
        return 'NO_ITEM';
      }
      return 'NO_ITEM';
    }
    return 'NO_MENU';
  } catch (e) {
    if (isAutomationDenied(e)) return 'DENIED_SE';
    if (isMenuAccessDenied(e)) return 'DENIED_MENU';
    if (!isAppRunning()) return 'NOT_RUNNING';
    var s = String(e || '');
    if (s.indexOf('-1728') !== -1 || /can't get/i.test(s)) return 'NO_MENU';
    throw e;
  }
})();`;
}

export const MENU_CONTROL_SCRIPTS = Object.freeze(
  Object.fromEntries(
    THIRD_PARTY_BUNDLES.map((bid) => [
      bid,
      Object.freeze(Object.fromEntries(VALID_ACTIONS.map((a) => [a, buildMenuControlScript(bid, a)]))),
    ]),
  ),
);

function isAppNotFoundErr(err) {
  const msg = `${err?.stderr || ''} ${err?.message || ''}`.toLowerCase();
  return msg.includes('unable to find application') || msg.includes('cannot find') || msg.includes('does not exist') || msg.includes('-10814');
}

export function inferResourcesRoot(moduleDir) {
  if (typeof moduleDir !== 'string' || !moduleDir) return null;
  const mUp = /^(.*?)[\\/]_up_[\\/]server[\\/]services[\\/]media[\\/]?$/.exec(moduleDir);
  if (mUp) return mUp[1] || (moduleDir.startsWith('/') ? '/' : '');
  const mDirect = /^(.*?[\\/]Contents[\\/]Resources)[\\/]server[\\/]services[\\/]media[\\/]?$/.exec(moduleDir);
  if (mDirect) return mDirect[1];
  return null;
}

export function resolveDefaultHelperPath(opts = {}) {
  const env = opts.env || process.env;
  const existsSync = opts.existsSync || nodeExistsSync;
  const moduleDir = opts.moduleDir || MODULE_DIR;
  const repoRoot = opts.repoRoot || DEFAULT_REPO_ROOT;
  const resourcesDir = opts.resourcesDir !== undefined
    ? opts.resourcesDir
    : (process.resourcesPath || inferResourcesRoot(moduleDir));

  if (Object.hasOwn(env, 'CGUI_MEDIA_KEY_HELPER_PATH')) {
    const raw = String(env.CGUI_MEDIA_KEY_HELPER_PATH ?? '').trim();
    return raw === '' ? null : raw;
  }

  if (resourcesDir) {
    const bundledPath = join(resourcesDir, 'darwin-media-key');
    if (existsSync(bundledPath)) return bundledPath;
  }

  const repoPath = join(repoRoot, 'vendor', 'darwin-media-key', 'darwin-media-key');
  if (existsSync(repoPath)) return repoPath;

  return null;
}

function defaultCanExecHelper(p) {
  if (typeof p !== 'string' || !p) return false;
  try {
    if (!nodeStatSync(p).isFile()) return false;
    nodeAccessSync(p, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function extractThirdPartyTrack(tp, probeData, bid, appId) {
  const rawTitles = [];
  if (Array.isArray(tp?.winTitles)) {
    for (const t of tp.winTitles) {
      if (typeof t === 'string' && t.trim()) rawTitles.push(t);
    }
  }
  if (typeof tp?.winTitle === 'string' && tp.winTitle.trim()) {
    rawTitles.push(tp.winTitle);
  }
  if (probeData?.thirdPartyBid === bid && typeof probeData?.thirdPartyTitle === 'string' && probeData.thirdPartyTitle.trim()) {
    rawTitles.push(probeData.thirdPartyTitle);
  }

  let fallback = null;
  for (const raw of rawTitles) {
    const parsed = parseWindowTitle(raw, appId);
    if (parsed.title && parsed.artist) return parsed;
    if (parsed.title && !fallback) fallback = parsed;
  }
  return fallback || { title: '', artist: '' };
}

/**
 * 统一 8 档选源排序纯函数（getStatus 与 control 严格共用）：
 * 30 native playing > 28 thirdParty playing+title > 25 thirdParty playing > 15 thirdParty title
 * > 5 thirdParty running > 4 native paused+track > 3 native cooling > 2 native stopped/无曲目/other。
 */
export function rankMediaCandidates(probeData, context = {}) {
  const runningRaw = Array.isArray(probeData?.running) ? probeData.running : [];
  const running = [];
  const seen = new Set();
  for (const b of runningRaw) {
    if (typeof b === 'string' && !seen.has(b) && matchAppByBundleId(b)) {
      seen.add(b);
      running.push(b);
    }
  }

  const candidates = [];
  let order = 0;

  for (const bid of running) {
    const app = matchAppByBundleId(bid);
    if (!app) continue;
    const myOrder = order++;

    if (Object.hasOwn(NATIVE_BUNDLES, bid)) {
      const target = NATIVE_BUNDLES[bid];
      const cooling = target === 'Music' ? Boolean(context.isMusicCooling) : Boolean(context.isSpotifyCooling);
      const info = probeData?.native?.[bid];

      if (!info || cooling) {
        candidates.push({
          kind: 'native',
          target,
          bid,
          app,
          cooling: true,
          state: 'unknown',
          playing: false,
          hasTrack: false,
          hasControlMenu: false,
          menuFound: false,
          menuProbed: false,
          emptyQueuePaused: false,
          score: 3,
          order: myOrder,
          title: '',
          artist: '',
          album: '',
          positionMs: 0,
          durationMs: 0,
          hasTimeline: false,
        });
      } else {
        const title = typeof info.title === 'string' ? info.title : '';
        const hasTrack = Boolean(title.trim());
        const state = typeof info.state === 'string' && info.state
          ? info.state.toLowerCase()
          : (info.playing ? 'playing' : (hasTrack ? 'paused' : 'stopped'));
        const playing = state === 'playing' || info.playing === true;
        const hasTimeline = Boolean(info.hasTimeline && hasTrack);

        let score = 2;
        if (playing) score = 30;
        else if (state === 'paused' && hasTrack) score = 4;

        candidates.push({
          kind: 'native',
          target,
          bid,
          app,
          cooling: false,
          state,
          playing,
          hasTrack,
          hasControlMenu: false,
          menuFound: false,
          menuProbed: false,
          emptyQueuePaused: false,
          score,
          order: myOrder,
          title,
          artist: typeof info.artist === 'string' ? info.artist : '',
          album: typeof info.album === 'string' ? info.album : '',
          positionMs: hasTimeline ? Math.max(0, Math.round(Number(info.positionMs) || 0)) : 0,
          durationMs: hasTimeline ? Math.max(0, Math.round(Number(info.durationMs) || 0)) : 0,
          hasTimeline,
        });
      }
      continue;
    }

    const tp = probeData?.thirdParty?.[bid] || null;
    const { title, artist } = extractThirdPartyTrack(tp, probeData, bid, app.id);
    const hasTrack = Boolean(title);
    const hasControlMenu = Boolean(tp?.hasControlMenu);
    const emptyQueuePaused = Boolean(tp?.emptyQueuePaused);
    const menuFound = typeof tp?.menuFound === 'boolean'
      ? tp.menuFound
      : Boolean(hasControlMenu || emptyQueuePaused);
    const menuProbed = Boolean(
      tp && (
        typeof tp.menuFound === 'boolean'
        || typeof tp.hasControlMenu === 'boolean'
        || typeof tp.playing === 'boolean'
        || tp.playing === null
        || typeof tp.emptyQueuePaused === 'boolean'
      ),
    );
    const playing = tp?.playing === true ? true : (tp?.playing === false ? false : null);

    let score = 5;
    if (playing === true && hasTrack) score = 28;
    else if (playing === true) score = 25;
    else if (hasTrack) score = 15;

    candidates.push({
      kind: 'third',
      target: null,
      bid,
      app,
      cooling: false,
      state: playing === true ? 'playing' : (playing === false ? 'paused' : 'unknown'),
      playing,
      hasTrack,
      hasControlMenu,
      menuFound,
      menuProbed,
      emptyQueuePaused,
      score,
      order: myOrder,
      title,
      artist,
      album: '',
      positionMs: 0,
      durationMs: 0,
      hasTimeline: false,
    });
  }

  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.score === 30) {
      const trackDiff = Number(b.hasTrack) - Number(a.hasTrack);
      if (trackDiff !== 0) return trackDiff;
    }
    if (a.kind === 'third' && b.kind === 'third') {
      const menuDiff = Number(b.hasControlMenu) - Number(a.hasControlMenu);
      if (menuDiff !== 0) return menuDiff;
    }
    return a.order - b.order;
  });

  return candidates;
}

function candidateNeedsHelper(candidate, context) {
  if (!candidate) return false;
  const runningThirdCount = Number(context?.runningThirdCount || 0);
  const sysEventsCooling = Boolean(context?.sysEventsCooling);
  const sysMenuCooling = Boolean(context?.sysMenuCooling);

  if (candidate.kind === 'native') {
    if (!candidate.cooling && candidate.playing === true) return false;
    if (!candidate.cooling && candidate.state === 'paused' && runningThirdCount === 0) return false;
    return true;
  }

  // 第三方存在可用标准控制菜单且未冷却：直接走菜单，不依赖 helper
  if (!sysEventsCooling && !sysMenuCooling && candidate.hasControlMenu) return false;
  // 三审重要 1：第三方存在标准控制菜单但全部可匹配项置灰禁用（含空队列停顿态）→ 禁跌落硬件键，不依赖 helper
  if (!sysEventsCooling && !sysMenuCooling && candidate.menuFound && !candidate.hasControlMenu) return false;
  return true;
}

/**
 * 单一 canControl 判定纯函数（与 control() 实际行为完全自洽）。
 */
export function computeCandidateCanControl(candidate, context = {}) {
  if (!candidate) return false;
  const runningThirdCount = Number(context.runningThirdCount || 0);
  const sysEventsCooling = Boolean(context.sysEventsCooling);
  const sysMenuCooling = Boolean(context.sysMenuCooling);
  const helperReady = Boolean(context.helperReady);

  if (candidate.kind === 'native') {
    if (!candidate.cooling && candidate.playing === true) return true;
    if (!candidate.cooling && candidate.state === 'paused' && runningThirdCount === 0) return true;
    return helperReady;
  }

  if (!sysEventsCooling && !sysMenuCooling) {
    if (candidate.hasControlMenu) return true;
    // 存在标准控制菜单栏但全部控制项置灰禁用（含空队列停顿态）：返回 false，与非 pause 返 UNAVAILABLE 自洽
    if (candidate.menuFound && !candidate.hasControlMenu) return false;
  }

  return helperReady;
}

export function createDarwinAdapter(deps = {}) {
  const execFile = deps.execFile || execFileAsync;
  const now = deps.now || Date.now;
  const existsSync = deps.existsSync || nodeExistsSync;
  const env = deps.env || process.env;
  const canExecHelper = deps.canExecHelper || defaultCanExecHelper;
  const transientExitGuardMs = typeof deps.transientExitGuardMs === 'number'
    ? deps.transientExitGuardMs
    : TRANSIENT_EXIT_GUARD_MS;

  const checkHelperAccess = deps.checkHelperAccess || (async (hp) => {
    try {
      const { stdout } = await execFile(hp, ['--check-access'], {
        timeout: OSA_TIMEOUT_MS,
        maxBuffer: 4096,
      });
      return String(stdout || '').trim() === 'ACCESS_OK';
    } catch {
      return false;
    }
  });

  // 4 个独立冷却目标：'Music' | 'Spotify' | 'System Events' | 'System Events Menu'
  const automationCooldown = new Map();
  let helperAccessCache = null; // { path, allowed, expiresAt }
  // 记录最近一次探测是否含高于空闲停止态（score > 2）的活跃候选，用于状态缓存窗口内的瞬退防误唤醒
  let lastProbeSnapshot = null; // { at, hadHigherNonStopped }

  const isTargetCooling = (target) => {
    const until = automationCooldown.get(target);
    return typeof until === 'number' && now() < until;
  };
  const markTargetDenied = (target) => {
    if (COOLDOWN_TARGETS.has(target)) {
      automationCooldown.set(target, now() + AUTOMATION_COOLDOWN_MS);
    }
  };

  function getHelperPath() {
    if (deps.helperPath !== undefined) {
      return deps.helperPath ? String(deps.helperPath) : null;
    }
    return resolveDefaultHelperPath({
      env,
      existsSync,
      moduleDir: deps.moduleDir,
      repoRoot: deps.repoRoot,
      resourcesDir: deps.resourcesDir,
    });
  }

  function setHelperAccessCache(hp, allowed) {
    const ok = Boolean(allowed);
    helperAccessCache = {
      path: hp,
      allowed: ok,
      expiresAt: now() + (ok ? HELPER_ACCESS_GRANTED_TTL_MS : HELPER_ACCESS_DENIED_TTL_MS),
    };
  }

  async function resolveHelperReady({ refresh = false } = {}) {
    const hp = getHelperPath();
    if (!hp || !canExecHelper(hp)) return false;
    if (
      !refresh
      && helperAccessCache
      && helperAccessCache.path === hp
      && now() < helperAccessCache.expiresAt
    ) {
      return helperAccessCache.allowed;
    }
    const allowed = Boolean(await checkHelperAccess(hp));
    setHelperAccessCache(hp, allowed);
    return allowed;
  }

  function runJxa(script) {
    return execFile('osascript', ['-l', 'JavaScript', '-e', script], {
      timeout: OSA_TIMEOUT_MS,
      maxBuffer: OSA_MAX_BUFFER,
    });
  }

  async function runProbe() {
    const skipMusic = isTargetCooling('Music');
    const skipSpotify = isTargetCooling('Spotify');
    const skipSysEvents = isTargetCooling('System Events');
    const skipSysMenu = isTargetCooling('System Events Menu');
    const mask = (skipMusic ? 1 : 0) | (skipSpotify ? 2 : 0) | (skipSysEvents ? 4 : 0) | (skipSysMenu ? 8 : 0);

    const { stdout } = await runJxa(PROBE_SCRIPTS[mask]);
    const raw = String(stdout || '').trim();
    if (!raw) return null;
    let data;
    try { data = JSON.parse(raw); } catch { return null; }

    if (Array.isArray(data.denied)) {
      for (const t of data.denied) markTargetDenied(t);
    }

    const running = Array.isArray(data.running) ? data.running.filter((b) => Boolean(matchAppByBundleId(b))) : [];
    return {
      running,
      native: data.native && typeof data.native === 'object' ? data.native : {},
      thirdParty: data.thirdParty && typeof data.thirdParty === 'object' ? data.thirdParty : {},
      thirdPartyBid: data.thirdPartyBid || null,
      thirdPartyTitle: data.thirdPartyTitle || null,
    };
  }

  async function listRunningBundles() {
    const { stdout } = await runJxa(RUNNING_ONLY_SCRIPT);
    const parsed = JSON.parse(String(stdout || '[]').trim() || '[]');
    return Array.isArray(parsed) ? parsed.filter((b) => Boolean(matchAppByBundleId(b))) : [];
  }

  async function invokeHelperMediaKey(action) {
    if (!Object.hasOwn(HELPER_ACTION_ARG, action)) {
      return { executed: false, reason: 'UNAVAILABLE' };
    }
    const hp = getHelperPath();
    if (!hp || !canExecHelper(hp)) {
      return { executed: false, reason: 'UNAVAILABLE' };
    }
    const helperArg = HELPER_ACTION_ARG[action];
    try {
      const { stdout } = await execFile(hp, [helperArg], {
        timeout: OSA_TIMEOUT_MS,
        maxBuffer: 16 * 1024,
      });
      if (String(stdout || '').trim() === 'OK') {
        setHelperAccessCache(hp, true);
        return { executed: true };
      }
      return { executed: false, reason: 'UNAVAILABLE' };
    } catch (err) {
      if (err?.killed || err?.code === 'ETIMEDOUT' || err?.signal) {
        throw err;
      }
      const exitCode = typeof err?.code === 'number' ? err.code : null;
      if (exitCode === 5) {
        setHelperAccessCache(hp, false);
        return { executed: false, reason: 'UNAVAILABLE' };
      }
      if (
        exitCode === 1
        || exitCode === 2
        || exitCode === 3
        || exitCode === 4
        || err?.code === 'ENOENT'
        || err?.code === 'EACCES'
        || err?.code === 'EPERM'
      ) {
        return { executed: false, reason: 'UNAVAILABLE' };
      }
      throw err;
    }
  }

  return {
    // 供白盒单测检视按目标隔离冷却态与 helper 权限缓存
    _getCooldownUntil(target) {
      return automationCooldown.get(target) || 0;
    },
    _getHelperAccessCache() {
      return helperAccessCache ? { ...helperAccessCache } : null;
    },

    async getStatus({ refresh = false } = {}) {
      const probe = await runProbe();
      if (!probe || probe.running.length === 0) {
        lastProbeSnapshot = { at: now(), hadHigherNonStopped: false };
        return { available: false, canControl: false };
      }

      const rankCtx = {
        isMusicCooling: isTargetCooling('Music'),
        isSpotifyCooling: isTargetCooling('Spotify'),
        isSysEventsCooling: isTargetCooling('System Events'),
        isSysMenuCooling: isTargetCooling('System Events Menu'),
      };
      const candidates = rankMediaCandidates(probe, rankCtx);
      if (candidates.length === 0) {
        lastProbeSnapshot = { at: now(), hadHigherNonStopped: false };
        return { available: false, canControl: false };
      }

      lastProbeSnapshot = {
        at: now(),
        hadHigherNonStopped: candidates.some((c) => c.score > 2),
      };

      const top = candidates[0];
      const runningThirdCount = candidates.filter((c) => c.kind === 'third').length;
      const baseCtx = {
        runningThirdCount,
        sysEventsCooling: rankCtx.isSysEventsCooling,
        sysMenuCooling: rankCtx.isSysMenuCooling,
      };
      const helperReady = candidateNeedsHelper(top, baseCtx)
        ? await resolveHelperReady({ refresh })
        : false;
      const canControl = computeCandidateCanControl(top, { ...baseCtx, helperReady });

      return {
        available: true,
        playing: top.playing === true,
        title: top.title,
        artist: top.artist,
        album: top.album,
        positionMs: top.positionMs,
        durationMs: top.durationMs,
        hasTimeline: top.hasTimeline,
        appId: top.app.id,
        appName: top.app.name,
        canControl,
      };
    },

    async control(action) {
      if (typeof action !== 'string' || !VALID_ACTIONS.includes(action)) {
        return { executed: false, reason: 'UNAVAILABLE' };
      }

      // 1. 单次探测与统一排序（硬红线 R4：无白名单播放器运行严禁发送全局媒体键）
      const probe = await runProbe();
      if (!probe || probe.running.length === 0) {
        lastProbeSnapshot = { at: now(), hadHigherNonStopped: false };
        return { executed: false, reason: 'UNAVAILABLE' };
      }

      const rankCtx = {
        isMusicCooling: isTargetCooling('Music'),
        isSpotifyCooling: isTargetCooling('Spotify'),
        isSysEventsCooling: isTargetCooling('System Events'),
        isSysMenuCooling: isTargetCooling('System Events Menu'),
      };
      const candidates = rankMediaCandidates(probe, rankCtx);
      if (candidates.length === 0) {
        lastProbeSnapshot = { at: now(), hadHigherNonStopped: false };
        return { executed: false, reason: 'UNAVAILABLE' };
      }

      const hadHigherNonStopped = candidates.some((c) => c.score > 2);
      const recentlyHadHigherNonStopped = Boolean(
        !hadHigherNonStopped
        && lastProbeSnapshot
        && lastProbeSnapshot.hadHigherNonStopped
        && (now() - lastProbeSnapshot.at) <= transientExitGuardMs,
      );
      lastProbeSnapshot = { at: now(), hadHigherNonStopped };

      if (recentlyHadHigherNonStopped) {
        return { executed: false, reason: 'UNAVAILABLE' };
      }

      const exitedBids = new Set();
      let lockedForHelper = null;

      // 2. 单循环锁定首位存活候选（仅 NOT_RUNNING 记入 exitedBids 才顺延下一高分候选）
      for (const cand of candidates) {
        // 瞬退防误唤醒门禁：所有高于 stopped 的候选均已瞬退，仅剩空闲 stopped 原生时禁止唤醒
        if (hadHigherNonStopped && cand.score === 2) {
          return { executed: false, reason: 'UNAVAILABLE' };
        }

        if (cand.kind === 'native') {
          const hasLiveThird = candidates.some((c) => c.kind === 'third' && !exitedBids.has(c.bid));
          const canUseNativeScript = !cand.cooling && (
            cand.playing === true
            || (cand.state === 'paused' && !hasLiveThird)
          );

          if (canUseNativeScript) {
            const scriptMap = Object.hasOwn(NATIVE_CONTROL_SCRIPTS, cand.target)
              ? NATIVE_CONTROL_SCRIPTS[cand.target]
              : null;
            const script = scriptMap && Object.hasOwn(scriptMap, action) ? scriptMap[action] : null;
            if (!script) {
              lockedForHelper = cand;
              break;
            }
            const { stdout } = await runJxa(script);
            const out = String(stdout || '').trim();
            if (out === 'OK') return { executed: true };
            if (out === 'NOT_RUNNING') {
              exitedBids.add(cand.bid);
              continue;
            }
            if (out === 'DENIED') {
              markTargetDenied(cand.target);
              lockedForHelper = cand;
              break;
            }
            lockedForHelper = cand;
            break;
          }

          // 未冷却且非播放非暂停（stopped / other）
          if (!cand.cooling && cand.state !== 'playing' && cand.state !== 'paused') {
            if (action === 'pause') {
              return { executed: true };
            }
            lockedForHelper = cand;
            break;
          }

          // 冷却中原生（cand.cooling === true）：锁定该存活目标走原生 helper 回退
          lockedForHelper = cand;
          break;
        }

        // cand.kind === 'third'
        const menuCoolingNow = isTargetCooling('System Events') || isTargetCooling('System Events Menu');

        // 三审重要 1：存在标准控制菜单栏，但所有可匹配控制项全部置灰禁用（含空队列停顿态）
        // → pause 幂等返回成功；非 pause 直接返回 UNAVAILABLE，严禁跌落硬件键
        if (!menuCoolingNow && cand.menuFound && !cand.hasControlMenu) {
          if (action === 'pause') {
            return { executed: true };
          }
          return { executed: false, reason: 'UNAVAILABLE' };
        }

        // 非播放态 pause 幂等快路径（消费 emptyQueuePaused 与 playing === false）
        if (action === 'pause' && (cand.emptyQueuePaused === true || cand.playing === false)) {
          return { executed: true };
        }

        // 具备可用标准控制菜单且未冷却（或原生在播瞬退顺延至未探过菜单的第三方时补试）
        const shouldTryMenu = !menuCoolingNow && (cand.hasControlMenu || cand.menuProbed === false);
        if (shouldTryMenu) {
          const bidScripts = Object.hasOwn(MENU_CONTROL_SCRIPTS, cand.bid)
            ? MENU_CONTROL_SCRIPTS[cand.bid]
            : null;
          const script = bidScripts && Object.hasOwn(bidScripts, action) ? bidScripts[action] : null;
          if (script) {
            const { stdout } = await runJxa(script);
            const out = String(stdout || '').trim();
            if (out === 'OK' || out === 'OK_IDEMPOTENT') {
              return { executed: true };
            }
            if (out === 'NOT_RUNNING') {
              exitedBids.add(cand.bid);
              continue;
            }
            if (out === 'ITEM_DISABLED') {
              // 菜单项明确置灰禁用（如队尾 next）：严禁跌落全局硬件键误切其他音源
              return { executed: false, reason: 'UNAVAILABLE' };
            }
            if (out === 'DENIED_SE') {
              markTargetDenied('System Events');
              lockedForHelper = cand;
              break;
            }
            if (out === 'DENIED_MENU') {
              markTargetDenied('System Events Menu');
              lockedForHelper = cand;
              break;
            }
            // 'NO_MENU' / 'NO_ITEM' / 其他：锁定该存活目标走 helper，严禁越界点击低分播放器菜单
            lockedForHelper = cand;
            break;
          }
        }

        // 无可用控制菜单栏或菜单权限已冷却：锁定该存活目标走 helper，严禁越界控制低分播放器
        lockedForHelper = cand;
        break;
      }

      // 3. 面向 lockedForHelper 执行可靠原生硬件媒体键回退
      if (!lockedForHelper) {
        return { executed: false, reason: 'UNAVAILABLE' };
      }
      return invokeHelperMediaKey(action);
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
