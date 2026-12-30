#!/usr/bin/env node
// r364-session-lru-and-full-scrubber 离线假 cloudflared 桩（遵循公开 CLI 输出契约，用于远程受限模式验收）
import fs from 'node:fs';

const argv = process.argv.slice(2);
const statePath = process.env.R364_FAKE_CF_STATE || '';
const pidFile = process.env.R364_PIDFILE || '';

if (pidFile) {
  try { fs.appendFileSync(pidFile, `fake-cloudflared ${process.pid}\n`); } catch { /* ignore */ }
}

function readState() {
  try { return JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { return { mode: 'quick-ok' }; }
}

if (argv.includes('--version') || argv.includes('-v') || argv[0] === 'version') {
  console.log('cloudflared version 2026.3.0 (built 2026-03-01)');
  process.exit(0);
}

const st = readState();
const slug = st.slug || 'r364-demo';
const host = st.hostname || `${slug}.trycloudflare.com`;

if (st.mode === 'fail') {
  process.stderr.write('ERR failed to start fake cloudflared tunnel\n');
  process.exit(1);
}

setTimeout(() => {
  process.stderr.write([
    'INF +--------------------------------------------------------------------------------------------+',
    'INF |  Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):  |',
    `INF |  https://${host}                                                                           |`,
    'INF +--------------------------------------------------------------------------------------------+',
    'INF Registered tunnel connection connIndex=0',
    '',
  ].join('\n'));
}, 80);

const keep = setInterval(() => {}, 60_000);
process.on('SIGTERM', () => { clearInterval(keep); process.exit(0); });
process.on('SIGINT', () => { clearInterval(keep); process.exit(0); });
