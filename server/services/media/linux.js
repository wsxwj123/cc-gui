// 跨平台系统媒体桥接 — Linux 实现（playerctl -a ASCII \x1f/\x1e 分隔择优 + 脱附 spawn 拉起）。
import { execFile as nodeExecFile, spawn as nodeSpawn } from 'node:child_process';
import { promisify } from 'node:util';
import {
  APP_LIST, SUPPORTED_APPS, VALID_ACTIONS,
  matchAppByLinuxPlayer, sanitizeAppName,
} from './apps.js';

const execFileAsync = promisify(nodeExecFile);
const CMD_TIMEOUT_MS = 1500;
const CMD_MAX_BUFFER = 128 * 1024;
const MISSING_PLAYERCTL_TTL_MS = 60_000;
const SPAWN_ERROR_WINDOW_MS = 150;

const SAFE_PLAYER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const METADATA_FORMAT = '{{status}}\x1f{{playerName}}\x1f{{xesam:title}}\x1f{{xesam:artist}}\x1f{{xesam:album}}\x1f{{position}}\x1f{{mpris:length}}\x1e';

const LINUX_CONTROL_CMD = Object.freeze({
  toggle: 'play-pause',
  play: 'play',
  pause: 'pause',
  next: 'next',
  prev: 'previous',
});

function isNoPlayerError(err) {
  const msg = `${err?.stderr || ''} ${err?.message || ''}`.toLowerCase();
  return msg.includes('no players found') || msg.includes('no player could handle');
}

function parseMetadataRecords(stdout) {
  const records = String(stdout || '').split('\x1e');
  const parsed = [];
  for (const rec of records) {
    const trimmed = rec.replace(/^[\r\n]+|[\r\n]+$/g, '');
    if (!trimmed) continue;
    const parts = trimmed.split('\x1f');
    if (parts.length < 7) continue;
    const clean = (s) => String(s || '').replace(/[\r\n]+/g, ' ').trim();
    const status = clean(parts[0]);
    const playerName = clean(parts[1]);
    const title = clean(parts[2]);
    const artist = clean(parts[3]);
    const album = clean(parts[4]);
    const posUs = Number(clean(parts[5]));
    const lenUs = Number(clean(parts[6]));
    const matched = matchAppByLinuxPlayer(playerName);
    const appId = matched ? matched.id : 'other';
    const appName = matched ? matched.name : (sanitizeAppName(playerName) || 'Media');
    const playing = status.toLowerCase() === 'playing';
    const durationMs = Number.isFinite(lenUs) && lenUs > 0 ? Math.round(lenUs / 1000) : 0;
    const hasTimeline = durationMs > 0;
    const positionMs = hasTimeline && Number.isFinite(posUs) && posUs >= 0
      ? Math.min(durationMs, Math.round(posUs / 1000))
      : 0;
    parsed.push({
      playing,
      isKnown: Boolean(matched),
      hasTitle: Boolean(title),
      safePlayerName: SAFE_PLAYER_NAME_RE.test(playerName) ? playerName : '',
      state: {
        available: true,
        playing,
        title,
        artist,
        album,
        positionMs,
        durationMs,
        hasTimeline,
        appId,
        appName,
        canControl: true,
      },
    });
  }
  return parsed;
}

function pickBestRecord(records) {
  if (!records.length) return null;
  let best = records[0];
  const rank = (r) => (r.playing ? 4 : 0) + (r.isKnown ? 2 : 0) + (r.hasTitle ? 1 : 0);
  let bestRank = rank(best);
  for (let i = 1; i < records.length; i++) {
    const r = rank(records[i]);
    if (r > bestRank) {
      best = records[i];
      bestRank = r;
    }
  }
  return best;
}

export function createLinuxAdapter(deps = {}) {
  const execFile = deps.execFile || execFileAsync;
  const spawn = deps.spawn || nodeSpawn;
  const env = deps.env || process.env;
  const now = deps.now || Date.now;
  const spawnWindowMs = typeof deps.spawnWindowMs === 'number' ? deps.spawnWindowMs : SPAWN_ERROR_WINDOW_MS;

  let playerctlMissingUntil = 0;
  let lastPickedPlayerName = '';

  async function ensurePlayerctl() {
    if (now() < playerctlMissingUntil) return false;
    try {
      await execFile('playerctl', ['--version'], { timeout: 1000, maxBuffer: 16 * 1024 });
      return true;
    } catch (err) {
      if (err?.code === 'ENOENT') {
        playerctlMissingUntil = now() + MISSING_PLAYERCTL_TTL_MS;
        return false;
      }
      throw err;
    }
  }

  async function probeBest() {
    if (now() < playerctlMissingUntil) return null;
    try {
      const { stdout } = await execFile(
        'playerctl',
        ['-a', 'metadata', '--format', METADATA_FORMAT],
        { timeout: CMD_TIMEOUT_MS, maxBuffer: CMD_MAX_BUFFER },
      );
      const records = parseMetadataRecords(stdout);
      const best = pickBestRecord(records);
      lastPickedPlayerName = best?.safePlayerName || '';
      return best;
    } catch (err) {
      if (err?.code === 'ENOENT') {
        playerctlMissingUntil = now() + MISSING_PLAYERCTL_TTL_MS;
        lastPickedPlayerName = '';
        return null;
      }
      if (isNoPlayerError(err)) {
        lastPickedPlayerName = '';
        return null;
      }
      throw err;
    }
  }

  async function findInstalledBin(app) {
    for (const bin of app.linuxBins) {
      try {
        await execFile('which', [bin], { timeout: 1000, maxBuffer: 16 * 1024 });
        return bin;
      } catch {
        // 继续尝试下一个候选名
      }
    }
    return null;
  }

  function spawnDetached(bin) {
    return new Promise((resolve, reject) => {
      let child;
      try {
        // 保持默认 shell: false、静态白名单 bin
        child = spawn(bin, [], { detached: true, stdio: 'ignore' });
      } catch (err) {
        reject(err);
        return;
      }
      let settled = false;
      const onEarlyError = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      };
      // 保留空 error 监听器：防止 150ms 启动窗口之后的异步 error 成为未捕获事件
      const onLateError = () => {};
      child.on('error', onEarlyError);
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (typeof child.removeListener === 'function') {
          child.removeListener('error', onEarlyError);
          child.on('error', onLateError);
        }
        try { child.unref?.(); } catch {}
        resolve();
      }, spawnWindowMs);
    });
  }

  return {
    async getStatus() {
      const best = await probeBest();
      if (!best) return { available: false, canControl: false };
      return best.state;
    },

    async control(action) {
      const cmd = typeof action === 'string' && Object.hasOwn(LINUX_CONTROL_CMD, action)
        ? LINUX_CONTROL_CMD[action]
        : null;
      if (!cmd) return { executed: false, reason: 'UNAVAILABLE' };
      const available = await ensurePlayerctl();
      if (!available) return { executed: false, reason: 'UNAVAILABLE' };

      const best = await probeBest();
      if (!best) return { executed: false, reason: 'UNAVAILABLE' };

      const args = best.safePlayerName
        ? ['-p', best.safePlayerName, cmd]
        : (lastPickedPlayerName && SAFE_PLAYER_NAME_RE.test(lastPickedPlayerName)
          ? ['-p', lastPickedPlayerName, cmd]
          : [cmd]);
      try {
        await execFile('playerctl', args, { timeout: CMD_TIMEOUT_MS, maxBuffer: CMD_MAX_BUFFER });
        return { executed: true };
      } catch (err) {
        if (err?.code === 'ENOENT') {
          playerctlMissingUntil = now() + MISSING_PLAYERCTL_TTL_MS;
          return { executed: false, reason: 'UNAVAILABLE' };
        }
        if (isNoPlayerError(err)) {
          return { executed: false, reason: 'UNAVAILABLE' };
        }
        throw err;
      }
    },

    async openApp(app) {
      if (!env.DISPLAY && !env.WAYLAND_DISPLAY) {
        return { opened: false, reason: 'APP_NOT_FOUND' };
      }
      const candidates = app === 'auto'
        ? APP_LIST
        : (typeof app === 'string' && Object.hasOwn(SUPPORTED_APPS, app) ? [SUPPORTED_APPS[app]] : []);
      if (candidates.length === 0) return { opened: false, reason: 'APP_NOT_FOUND' };

      let pickedApp = null;
      let pickedBin = null;
      for (const candidate of candidates) {
        const bin = await findInstalledBin(candidate);
        if (bin) {
          pickedApp = candidate;
          pickedBin = bin;
          break;
        }
      }
      if (!pickedApp || !pickedBin) {
        return { opened: false, reason: 'APP_NOT_FOUND' };
      }

      await spawnDetached(pickedBin);
      return { opened: true, app: pickedApp.id };
    },
  };
}
