#!/usr/bin/env node
/**
 * r305 隔离黑盒验收专用 macOS `open` 命令替身。
 * 拦截 POST /api/media/open 经 PATH 调用的 `open`，绝不在宿主机拉起任何真实应用。
 */

import fs from 'node:fs';

const STATE_FILE = process.env.R305_STATE_FILE;
const AUDIT_FILE = process.env.R305_AUDIT_FILE;

function appendAudit(entry) {
  if (!AUDIT_FILE) return;
  try {
    fs.appendFileSync(AUDIT_FILE, `${JSON.stringify({ ts: Date.now(), ...entry })}\n`, 'utf8');
  } catch { /* 忽略 */ }
}

function readState() {
  if (!STATE_FILE || !fs.existsSync(STATE_FILE)) {
    return {
      installedApps: [
        'NeteaseMusic', 'com.netease.163music',
        'QQMusic', 'com.tencent.QQMusicMac',
        'Spotify', 'com.spotify.client',
        'Music', 'com.apple.Music',
      ],
    };
  }
  return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
}

const args = process.argv.slice(2);
const state = readState();
const installed = new Set(
  (state.installedApps || []).map((s) => String(s).replace(/\.app$/i, '').toLowerCase()),
);

let target = '';
for (let i = 0; i < args.length; i += 1) {
  if ((args[i] === '-a' || args[i] === '-b') && i + 1 < args.length) {
    target = args[++i];
  }
}
if (!target && args.length > 0) target = args[args.length - 1];

const normTarget = target.replace(/\.app$/i, '').toLowerCase();
const found = installed.has(normTarget);

appendAudit({ type: 'open_call', args, target, found });

if (!found) {
  process.stderr.write(`Unable to find application named '${target}'\n`);
  process.exit(1);
}
process.exit(0);
