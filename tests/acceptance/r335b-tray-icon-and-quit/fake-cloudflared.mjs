#!/usr/bin/env node
// r335b 离线假 cloudflared 桩（零公网外呼）
// 仅用于验证受控公网隧道 standard / readonly-approve 权限档对 PUT /api/prefs/close-behavior 的 403 拦截契约。
import crypto from 'node:crypto';
import fs from 'node:fs';

const argv = process.argv.slice(2);
const statePath = process.env.R335B_FAKE_CF_STATE || '';
const pidLogPath = process.env.R335B_FAKE_CF_PIDS || '';
const globalPidFile = process.env.R335B_PIDFILE || '';

function readState() {
  if (!statePath) return {};
  try {
    return JSON.parse(fs.readFileSync(statePath, 'utf8')) || {};
  } catch {
    return {};
  }
}

function appendSafe(p, line) {
  if (!p) return;
  try { fs.appendFileSync(p, line); } catch { /* 忽略 */ }
}

if (argv.includes('--version') || argv.includes('-v') || argv[0] === 'version') {
  process.stdout.write('cloudflared version 2026.2.1 (built 2026-02-01-0000 UTC)\n');
  process.exit(0);
}

appendSafe(pidLogPath, `fake-cloudflared ${process.pid}\n`);
appendSafe(globalPidFile, `fake-cloudflared ${process.pid}\n`);

if (process.stdin && !process.stdin.isTTY) {
  process.stdin.resume();
  process.stdin.on('error', () => {});
}

const state = readState();
const slug = String(state.slug || `r335b-${crypto.randomBytes(4).toString('hex')}`).toLowerCase();
const url = `https://${slug}.trycloudflare.com`;

setTimeout(() => {
  process.stderr.write(`${new Date().toISOString()} INF Requesting new quick Tunnel on trycloudflare.com...\n`);
  process.stderr.write(`${new Date().toISOString()} INF |  ${url}  |\n`);
  process.stderr.write(`${new Date().toISOString()} INF Registered tunnel connection connIndex=0 connection=${crypto.randomUUID()} event=0 ip=198.51.100.11 location=hkg01 protocol=quic\n`);
}, Number(state.startDelayMs ?? 100));

const keepalive = setInterval(() => {}, 60_000);
const shutdown = () => {
  clearInterval(keepalive);
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
