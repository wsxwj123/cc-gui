#!/usr/bin/env node
// r347 离线假 cloudflared 可执行桩（零公网外呼）
// 仅用于 B28 公网托管隧道（readonly-approve / standard）本地黑盒仿真：
//   - --version / -v / version
//   - tunnel --url http://127.0.0.1:<port>（stderr 输出 trycloudflare.com 域名）
import crypto from 'node:crypto';
import fs from 'node:fs';

const argv = process.argv.slice(2);
const statePath = process.env.R347_FAKE_CF_STATE || '';
const pidLogPath = process.env.R347_FAKE_CF_PIDS || '';
const globalPidFile = process.env.R347_PIDFILE || '';

function readState() {
  if (!statePath) return {};
  try {
    return JSON.parse(fs.readFileSync(statePath, 'utf8')) || {};
  } catch {
    return {};
  }
}

function appendFileSafe(p, line) {
  if (!p) return;
  try { fs.appendFileSync(p, line); } catch { /* 忽略 */ }
}

if (argv.includes('--version') || argv.includes('-v') || argv[0] === 'version') {
  process.stdout.write('cloudflared version 2026.2.1 (built 2026-02-01-0000 UTC)\n');
  process.exit(0);
}

appendFileSafe(pidLogPath, `fake-cloudflared ${process.pid}\n`);
appendFileSafe(globalPidFile, `fake-cloudflared ${process.pid}\n`);

if (process.stdin && !process.stdin.isTTY) {
  process.stdin.resume();
  process.stdin.on('error', () => {});
}

const state = readState();
const slug = String(state.slug || `r347-${crypto.randomBytes(4).toString('hex')}`).toLowerCase();
const url = `https://${slug}.trycloudflare.com`;

setTimeout(() => {
  process.stderr.write(`${new Date().toISOString()} INF Requesting new quick Tunnel on trycloudflare.com...\n`);
  process.stderr.write(`${new Date().toISOString()} INF +--------------------------------------------------------------------------------------------+\n`);
  process.stderr.write(`${new Date().toISOString()} INF |  Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):  |\n`);
  process.stderr.write(`${new Date().toISOString()} INF |  ${url}                                                          |\n`);
  process.stderr.write(`${new Date().toISOString()} INF +--------------------------------------------------------------------------------------------+\n`);
  process.stderr.write(`${new Date().toISOString()} INF Registered tunnel connection connIndex=0 connection=${crypto.randomUUID()} event=0 ip=198.51.100.11 location=hkg01 protocol=quic\n`);
}, Number(state.startDelayMs ?? 100));

setInterval(() => {}, 60_000);

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
