// port-in-use-exit 验收用例的公共起后端工具。只通过命令行(node server/index.js)与 HTTP 接口交互。
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, '..', '..', '..');
const PRELOAD = path.join(REPO, 'tests', 'unit', 'q8-helpers', 'cu-preload.mjs');
const ENTRY = path.join(REPO, 'server', 'index.js');

const FORBIDDEN = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);
const isForbidden = (p) => FORBIDDEN.has(p) || (p >= 6703 && p <= 6709);

const homes = [];

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(pred, timeoutMs, stepMs = 100) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if (pred()) return true;
    if (Date.now() >= end) return false;
    await sleep(stepMs);
  }
}

// 向系统要临时端口(在 0.0.0.0 上取,保证 127.0.0.1 与 0.0.0.0 都空闲)
export async function freePort() {
  for (;;) {
    const s = net.createServer();
    await new Promise((res, rej) => { s.once('error', rej); s.listen(0, '0.0.0.0', res); });
    const p = s.address().port;
    await new Promise((r) => s.close(r));
    if (!isForbidden(p)) return p;
  }
}

// 占位监听:收到连接立即关闭连接
export async function placeholder(host, port) {
  const s = net.createServer((sock) => sock.destroy());
  await new Promise((res, rej) => { s.once('error', rej); s.listen(port, host, res); });
  return { close: () => new Promise((r) => s.close(() => r())) };
}

export function startBackend({ host, port, tauri = false }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'piue-'));
  homes.push(home);
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('ANTHROPIC_')) delete env[k];
  for (const k of ['CLAUDE_CONFIG_DIR', 'CGUI_ENABLE_LOCAL_ROUTES', 'CGUI_WATCHDOG', 'CGUI_TAURI']) delete env[k];
  Object.assign(env, {
    HOME: home, USERPROFILE: home, CU_TEST_HOME: home,
    PORT: String(port), HOST: host, CGUI_DISABLE_FILE_WATCHER: '1',
  });
  if (tauri) env.CGUI_TAURI = '1';
  const child = spawn(process.execPath, ['--import', PRELOAD, ENTRY], {
    cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const b = { child, home, stdout: '', stderr: '', done: false, exit: null };
  child.stdout.on('data', (d) => { b.stdout += d; });
  child.stderr.on('data', (d) => { b.stderr += d; });
  b.exited = new Promise((res) => {
    child.once('exit', (code, signal) => { b.done = true; b.exit = { code, signal }; res(b.exit); });
    child.once('error', (e) => { b.done = true; b.exit = { code: null, signal: null, error: e }; res(b.exit); });
  });
  b.all = () => b.stdout + b.stderr;
  b.waitReady = (ms = 15000) => waitFor(() => b.stdout.includes('server READY') || b.done, ms)
    .then(() => b.stdout.includes('server READY'));
  // 最多等 ms 毫秒让进程自己退出;返回是否已退出
  b.waitExit = async (ms) => { await waitFor(() => b.done, ms); return b.done; };
  return b;
}

// 只结束自己起的进程:先 SIGTERM,3 秒不退再 SIGKILL
export async function stopBackend(b) {
  if (!b || b.done) return;
  try { b.child.kill('SIGTERM'); } catch { /* 已退出 */ }
  if (await waitFor(() => b.done, 3000)) return;
  try { b.child.kill('SIGKILL'); } catch { /* 已退出 */ }
  await waitFor(() => b.done, 3000);
}

export function removeHomes() {
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
}

// crash.log 每行一条 JSON;返回解析后的行(解析失败的行忽略)
export function readCrashLines(home) {
  const f = path.join(home, '.claude-gui', 'crash.log');
  if (!fs.existsSync(f)) return null;
  const rows = [];
  for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { /* 非 JSON 行忽略 */ }
  }
  return rows;
}

export const crashHas = (rows, code) =>
  Array.isArray(rows) && rows.some((r) => typeof r.stack === 'string' && r.stack.includes(code));

// 返回 HTTP 状态码;连接失败返回错误描述字符串(便于断言给出清楚的失败信息)
export async function httpStatus(url, init) {
  try {
    const r = await fetch(url, { ...init, signal: AbortSignal.timeout(3000) });
    return r.status;
  } catch (e) {
    return `fetch-failed:${e?.cause?.code || e?.name || e}`;
  }
}

export async function postJson(url, body) {
  const r = await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
  });
  let json = null;
  try { json = await r.json(); } catch { /* 非 JSON */ }
  return { status: r.status, json };
}

// 轮询直到 /api/health 返回 200 或超时;返回最后一次的状态
export async function pollHealth(port, ms) {
  const end = Date.now() + ms;
  let last = 'not-polled';
  for (;;) {
    last = await httpStatus(`http://127.0.0.1:${port}/api/health`);
    if (last === 200 || Date.now() >= end) return last;
    await sleep(200);
  }
}
