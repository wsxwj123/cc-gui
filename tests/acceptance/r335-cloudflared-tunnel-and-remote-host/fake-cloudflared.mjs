#!/usr/bin/env node
// r335 离线假 cloudflared 可执行桩（零公网外呼）
// 仅按公开 cloudflared CLI 外部行为仿真：
//   - --version / version
//   - tunnel --url http://127.0.0.1:<port>  （快速隧道，stderr 输出 trycloudflare.com 地址）
//   - tunnel ... run                         （命名隧道，stderr 输出 Registered tunnel connection）
// 状态控制通过 R335_FAKE_CF_STATE JSON 文件动态切换，调用轨迹与派生进程 PID 写入对应日志，
// 供黑盒测试断言进程参数零明文令牌及进程树完全清理。
import crypto from 'node:crypto';
import fs from 'node:fs';
import { spawn } from 'node:child_process';

const argv = process.argv.slice(2);
const statePath = process.env.R335_FAKE_CF_STATE || '';
const callsLogPath = process.env.R335_FAKE_CF_CALLS || '';
const pidLogPath = process.env.R335_FAKE_CF_PIDS || '';
const globalPidFile = process.env.R335_PIDFILE || '';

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

function recordPid(name, pid) {
  if (!pid) return;
  appendFileSafe(pidLogPath, `${name} ${pid}\n`);
  appendFileSafe(globalPidFile, `${name} ${pid}\n`);
}

const state = readState();

// 1. 版本查询：cloudflared --version / version / -v
if (argv.includes('--version') || argv.includes('-v') || argv[0] === 'version') {
  const ver = state.version || '2026.2.1';
  process.stdout.write(`cloudflared version ${ver} (built 2026-02-01-0000 UTC)\n`);
  process.exit(0);
}

// 2. 记录脱敏调用信息（保留 argv 原文用于断言不含明文 token）
const isNamedRun = argv.includes('run');
const tokenFileIdx = argv.findIndex((a) => a === '--token-file');
const hasTokenFile = tokenFileIdx >= 0 && Boolean(argv[tokenFileIdx + 1]);
const hasEnvToken = Boolean(process.env.TUNNEL_TOKEN);
appendFileSafe(callsLogPath, `${JSON.stringify({
  ts: Date.now(),
  pid: process.pid,
  ppid: process.ppid,
  isNamedRun,
  argv,
  hasEnvToken,
  hasTokenFile,
})}\n`);

recordPid('fake-cloudflared', process.pid);

// 派生一个轻量无害子进程，用于检验后端关闭/熔断时是否清理整个进程树（不留孤儿）
let helperChild = null;
if (state.spawnHelper !== false) {
  helperChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000);'], {
    stdio: 'ignore',
  });
  recordPid('fake-cloudflared-child', helperChild.pid);
}

// 允许从 stdin 消费 token（若调用方通过 stdin 传入），避免 EPIPE
if (process.stdin && !process.stdin.isTTY) {
  process.stdin.resume();
  process.stdin.on('error', () => {});
}

const mode = state.mode || (isNamedRun ? 'named-ok' : 'quick-ok');

if (mode === 'exit-fail') {
  process.stderr.write(`${new Date().toISOString()} ERR failed to establish fake cloudflared tunnel (simulated exit-fail)\n`);
  if (helperChild) { try { helperChild.kill('SIGKILL'); } catch { /* 忽略 */ } }
  process.exit(1);
}

if (mode === 'hang') {
  process.stderr.write(`${new Date().toISOString()} INF Starting fake cloudflared tunnel (simulated hang)...\n`);
  setInterval(() => {}, 60_000);
} else if (isNamedRun || mode === 'named-ok') {
  const delayMs = Number(state.startDelayMs ?? 120);
  setTimeout(() => {
    const connId = crypto.randomUUID();
    process.stderr.write(`${new Date().toISOString()} INF Starting tunnel tunnelID=${crypto.randomUUID()}\n`);
    process.stderr.write(`${new Date().toISOString()} INF Registered tunnel connection connIndex=0 connection=${connId} event=0 ip=198.51.100.10 location=hkg01 protocol=quic\n`);
    if (mode === 'crash-after-start') {
      const crashMs = Number(state.crashAfterMs ?? 600);
      setTimeout(() => {
        process.stderr.write(`${new Date().toISOString()} ERR simulated unexpected tunnel crash\n`);
        if (helperChild) { try { helperChild.kill('SIGKILL'); } catch { /* 忽略 */ } }
        process.exit(1);
      }, crashMs);
    }
  }, delayMs);
  setInterval(() => {}, 60_000);
} else {
  const delayMs = Number(state.startDelayMs ?? 120);
  const slug = String(state.slug || `r335-${crypto.randomBytes(4).toString('hex')}`).toLowerCase();
  const url = `https://${slug}.trycloudflare.com`;
  setTimeout(() => {
    process.stderr.write(`${new Date().toISOString()} INF Requesting new quick Tunnel on trycloudflare.com...\n`);
    process.stderr.write(`${new Date().toISOString()} INF +--------------------------------------------------------------------------------------------+\n`);
    process.stderr.write(`${new Date().toISOString()} INF |  Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):  |\n`);
    process.stderr.write(`${new Date().toISOString()} INF |  ${url}                                                          |\n`);
    process.stderr.write(`${new Date().toISOString()} INF +--------------------------------------------------------------------------------------------+\n`);
    process.stderr.write(`${new Date().toISOString()} INF Registered tunnel connection connIndex=0 connection=${crypto.randomUUID()} event=0 ip=198.51.100.11 location=hkg01 protocol=quic\n`);
    if (mode === 'crash-after-start') {
      const crashMs = Number(state.crashAfterMs ?? 600);
      setTimeout(() => {
        process.stderr.write(`${new Date().toISOString()} ERR simulated unexpected quick tunnel crash\n`);
        if (helperChild) { try { helperChild.kill('SIGKILL'); } catch { /* 忽略 */ } }
        process.exit(1);
      }, crashMs);
    }
  }, delayMs);
  setInterval(() => {}, 60_000);
}

// 仅退出自身以验证后端是否按进程组清理整棵树（若后端仅 SIGTERM 自身，子进程检查可捕捉泄露）
process.on('SIGTERM', () => {
  process.exit(0);
});
process.on('SIGINT', () => {
  process.exit(0);
});
