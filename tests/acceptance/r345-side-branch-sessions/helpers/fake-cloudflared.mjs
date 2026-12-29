#!/usr/bin/env node
// r345-side-branch-sessions 离线假 cloudflared 可执行桩（零公网外呼，供 B27 验证公网托管隧道分级门禁）
import crypto from 'node:crypto';
import fs from 'node:fs';

const argv = process.argv.slice(2);
const statePath = process.env.R345_FAKE_CF_STATE || '';
const pidFile = process.env.R345_PIDFILE || '';

function readState() {
  if (!statePath) return {};
  try { return JSON.parse(fs.readFileSync(statePath, 'utf8')) || {}; } catch { return {}; }
}

if (pidFile) {
  try { fs.appendFileSync(pidFile, `fake-cloudflared ${process.pid}\n`); } catch { /* 忽略 */ }
}

if (argv.includes('--version') || argv.includes('-v') || argv[0] === 'version') {
  process.stdout.write('cloudflared version 2026.2.1 (built 2026-02-01-0000 UTC)\n');
  process.exit(0);
}

if (process.stdin && !process.stdin.isTTY) {
  process.stdin.resume();
  process.stdin.on('error', () => {});
}

const state = readState();
const slug = String(state.slug || `r345-${crypto.randomBytes(4).toString('hex')}`).toLowerCase();
const url = `https://${slug}.trycloudflare.com`;

setTimeout(() => {
  process.stderr.write(`${new Date().toISOString()} INF Requesting new quick Tunnel on trycloudflare.com...\n`);
  process.stderr.write(`${new Date().toISOString()} INF |  ${url}  |\n`);
  process.stderr.write(`${new Date().toISOString()} INF Registered tunnel connection connIndex=0 connection=${crypto.randomUUID()} event=0 ip=198.51.100.11 location=hkg01 protocol=quic\n`);
}, Number(state.startDelayMs ?? 100));

setInterval(() => {}, 60_000);
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
