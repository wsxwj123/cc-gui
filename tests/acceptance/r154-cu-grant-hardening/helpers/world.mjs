// r154-cu-grant-hardening 的测试世界（r250 新接口）:假家目录 + 自备假驱动 + 隔离的服务实例 + HTTP / WebSocket 客户端。
//
// 铁规:
//   · 被测进程 server/index.js 用 `--import helpers/preload.mjs` 起,家目录被指到本套件 .artifacts 下的假目录,
//     真实 ~/.claude-gui、~/.claude.json 一个字节不碰;
//   · CCGUI_CUA_DRIVER 指向按 INTERFACE §6 应答的自备假驱动（--version 输出 cua-driver <版本>）;
//     旧引擎的假 python helper/venv 与 ~/.claude.json 旧登记已随 r250 删除;
//   · 端口只用 6700-6999,硬拒 6677 / 6689 / 6710;杀进程只按记录下来的 pid;
//   · 观测只用公开面:HTTP 状态码/响应体、WebSocket 帧、授权/状态文件、服务日志、文档。
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import WebSocket from 'ws';
import { expect } from '@playwright/test';
import { stopInstance, waitHealthy } from '../../cu-grant-ui-20260913/helpers/harness.mjs';

export { stopInstance };
const here = path.dirname(fileURLToPath(import.meta.url));
export const suiteDir = path.resolve(here, '..');
export const worktree = path.resolve(process.env.WORKTREE || path.join(suiteDir, '..', '..', '..'));
export const artifacts = path.join(suiteDir, '.artifacts');
const PRELOAD_URL = pathToFileURL(path.join(here, 'preload.mjs')).href;
const FAKE_DRIVER_SOURCE = path.resolve(here, '..', '..', 'r250-cu-embed', 'helpers', 'fake-driver.mjs');
export const SERVER_ENTRY = path.join(worktree, 'server', 'index.js');
export const TOKEN_HEADER = 'X-CGUI-Grant-Token';

export const ID = {
  textedit: 'com.apple.TextEdit', terminal: 'com.apple.Terminal', notes: 'com.apple.Notes',
  gui: 'com.claudegui.desktop', guiDs: 'com.claudegui.desktop.ds',
};
const win = (id, pid, app, bundleId, title, x) => ({ id, pid, app, bundleId, title, bounds: { x, y: 60, w: 600, h: 400 }, displayId: 1 });
export const WIN = {
  textedit: win(6001, 4101, 'TextEdit', ID.textedit, 'R154-TEXTEDIT-DOC', 50),
  terminal: win(6002, 4102, 'Terminal', ID.terminal, 'R154-TERMINAL-SECRET', 700),
  gui: win(6003, 4103, 'CC-GUI', ID.gui, 'R154-GUI-SECRET', 1300),
  guiDs: win(6004, 4104, 'CC-GUI-DS', ID.guiDs, 'R154-GUIDS-SECRET', 1900),
  notes: win(6005, 4105, 'Notes', ID.notes, 'R154-NOTES-DOC', 2500),
};

// ───────────────────────── 假世界 ─────────────────────────

/** 子进程环境:去掉宿主的 ANTHROPIC_*,以及一切 CU_ALLOW_*(本套件不真输入、不开夹具窗口,宿主 shell 里设了也不透传)。 */
const cleanEnv = (env) => {
  const e = { ...env };
  for (const k of Object.keys(e)) if (k.startsWith('ANTHROPIC_') || k.startsWith('CU_ALLOW_')) delete e[k];
  return e;
};

const v2Empty = () => ({
  version: 2,
  screenScope: { granted: false, grantedAt: null },
  clipboard: { granted: false, grantedAt: null },
  browserProfile: { granted: false, grantedAt: null },
  foreground: { granted: false, grantedAt: null, expiresAt: null },
  apps: {},
});

export function makeWorld(label) {
  const base = path.join(artifacts, `${label}-${crypto.randomBytes(3).toString('hex')}`);
  const home = path.join(base, 'home');
  const runtime = path.join(home, '.claude-gui', 'cu-runtime');
  const driverLog = path.join(base, 'driver.jsonl');
  const scenarioFile = path.join(base, 'scenario.json');
  fs.mkdirSync(runtime, { recursive: true });
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  // 钉成回环:公开版首启会自愈成 0.0.0.0 + 随机密码
  fs.writeFileSync(path.join(home, '.claude-gui', 'network.json'), JSON.stringify({ host: '127.0.0.1' }));
  // 不登记旧 ccgui-computer-use（legacyRegistration 应为 false）；面板授权区在已安装时显示。
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: {} }, null, 2));
  fs.writeFileSync(path.join(runtime, 'state.json'), JSON.stringify({ enabled: true, thirdPartyLoad: true, migratedFrom: null }, null, 2));
  // 自备假驱动
  const driverDir = path.join(base, 'cua-driver');
  fs.mkdirSync(driverDir, { recursive: true });
  const driverPath = path.join(driverDir, 'cua-driver');
  fs.writeFileSync(driverPath, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_DRIVER_SOURCE}" "$@"\n`);
  fs.chmodSync(driverPath, 0o755);
  fs.writeFileSync(driverLog, '');
  fs.writeFileSync(scenarioFile, '{}');
  const w = {
    label, base, home, runtime, driverPath, driverLog, scenarioFile,
    grantsFile: path.join(runtime, 'grants.json'),
    env: { HOME: home, USERPROFILE: home, R154_FAKE_HOME: home, CCGUI_CUA_DRIVER: driverPath, CUA_FAKE_DRIVER_LOG: driverLog, CUA_FAKE_DRIVER_SCENARIO: scenarioFile },
    /** 直接写 v2 授权文件(播种:模拟"用户在别处操作过")。 */
    setGrants({ apps = [], screenScope = false } = {}) {
      const now = new Date().toISOString();
      const g = v2Empty();
      g.screenScope = { granted: !!screenScope, grantedAt: screenScope ? now : null };
      for (const id of apps) g.apps[id] = { name: id, grantedAt: now };
      fs.writeFileSync(w.grantsFile, JSON.stringify(g, null, 2));
    },
    /** 预置旧版 v1 授权文件（测 v1 内存迁移与首次写回备份）。 */
    setGrantsV1({ apps = [], screenScope = false } = {}) {
      fs.mkdirSync(w.runtime, { recursive: true });
      const now = new Date().toISOString();
      const g = { version: 1, screenScope: { granted: !!screenScope, grantedAt: screenScope ? now : null }, apps: {} };
      for (const id of apps) g.apps[id] = { name: id, grantedAt: now, foreground: true };
      fs.writeFileSync(w.grantsFile, JSON.stringify(g, null, 2));
    },
    setScenario(obj) { fs.writeFileSync(scenarioFile, JSON.stringify(obj)); },
    rawGrants() { try { return fs.readFileSync(w.grantsFile, 'utf8'); } catch { return null; } },
    fileAppIds() { try { return Object.keys(JSON.parse(w.rawGrants()).apps || {}); } catch { return []; } },
  };
  w.setGrants({});
  return w;
}

// ───────────────────────── 服务实例 ─────────────────────────

const RESERVED = new Set([6677, 6689, 6710]);
export function pickPort() {
  const start = Math.floor(Math.random() * 300);
  for (let i = 0; i < 300; i += 1) {
    const port = 6700 + ((start + i) % 300);
    if (RESERVED.has(port)) continue;
    const out = spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8' });
    if (!String(out.stdout || '').trim()) return port;
  }
  throw new Error('ENVIRONMENT_BLOCKED: 6700-6999 没有空闲端口');
}

export function trackPid(pid) {
  fs.mkdirSync(artifacts, { recursive: true });
  fs.appendFileSync(path.join(artifacts, 'pids.txt'), `${pid}\n`);
}

function listenerPids(port) {
  const out = spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8' });
  return String(out.stdout || '').split('\n').map((l) => Number(l.trim())).filter(Boolean);
}

/** 起一个隔离的后端实例(HTTP + /ws)。返回 { pid, port, base, logPath, readLog }。 */
export async function startServer(world, { label = 'server', env = {} } = {}) {
  const port = pickPort();
  const logPath = path.join(world.base, `${label}.log`);
  const log = fs.openSync(logPath, 'a');
  const childEnv = cleanEnv({ ...process.env, ...world.env, PORT: String(port), CGUI_DISABLE_FILE_WATCHER: '1', ...env });
  let exited = false;
  const proc = spawn(process.execPath, ['--import', PRELOAD_URL, SERVER_ENTRY], {
    cwd: path.dirname(SERVER_ENTRY), env: childEnv, stdio: ['ignore', log, log],
  });
  trackPid(proc.pid);
  proc.on('exit', () => { exited = true; });
  const healthy = await waitHealthy(port, 40_000);
  const listeners = listenerPids(port);
  if (!healthy || exited || !listeners.includes(proc.pid)) {
    try { process.kill(proc.pid, 'SIGKILL'); } catch { /* 已退 */ }
    throw new Error(`ENVIRONMENT_BLOCKED: 实例没起来或端口被别人占了(端口 ${port},听众 ${listeners.join(',') || '无'},进程${exited ? '已退出' : '在跑'});看 ${logPath}`);
  }
  return { pid: proc.pid, port, base: `http://127.0.0.1:${port}`, logPath, readLog: () => fs.readFileSync(logPath, 'utf8') };
}

// ───────────────────────── HTTP ─────────────────────────

/** 原始 HTTP 请求(用 node:http:能精确控制请求头,包括"同名头发两次")。 */
export function httpRequest(base, { method = 'GET', pathname, headers = {}, body } = {}) {
  const u = new URL(base);
  const payload = body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: u.hostname, port: u.port, method, path: pathname,
      headers: { ...(payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }), ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON 也是有效观测 */ }
        resolve({ status: res.statusCode, headers: res.headers, json, text });
      });
    });
    req.setTimeout(30_000, () => req.destroy(new Error('请求超时 30s')));
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

/** token: undefined=不带头;string=带一次;数组=同名头重复发送。 */
export const postGrants = (base, body, token) => httpRequest(base, {
  method: 'POST', pathname: '/api/computer-use/grants', body, headers: token === undefined ? {} : { [TOKEN_HEADER]: token },
});
export const getGrants = (base) => httpRequest(base, { pathname: '/api/computer-use/grants' });
export const getStatus = (base) => httpRequest(base, { pathname: '/api/computer-use/status' });
export const postDoctor = (base) => httpRequest(base, { method: 'POST', pathname: '/api/computer-use/doctor', body: {} });
export async function grantedIds(base) {
  const r = await getGrants(base);
  return (r.json?.apps || []).map((a) => (typeof a === 'string' ? a : a?.bundleId));
}
export async function screenScopeGranted(base) {
  return (await getGrants(base)).json?.screenScope?.granted;
}
export const lower = (ids) => [...ids].map((s) => String(s).toLowerCase());

// ───────────────────────── WebSocket 与面板凭证 ─────────────────────────

/** 开一个 /ws 连接,收帧;默认带同源 Origin(像面板那样)。永不抛错,所有结果都在返回值里。 */
export function openWs(base, { origin, waitMs = 2500, lingerMs = 0 } = {}) {
  const u = new URL(base);
  return new Promise((resolve) => {
    const out = { opened: false, frames: [], status: undefined, error: undefined, closeCode: undefined };
    let settled = false;
    let lingerTimer = null;
    const ws = new WebSocket(`ws://${u.host}/ws`, { origin: origin ?? `http://${u.host}` });
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(lingerTimer);
      try { ws.terminate(); } catch { /* 已关 */ }
      resolve(out);
    };
    const timer = setTimeout(finish, waitMs);
    ws.on('open', () => { out.opened = true; });
    ws.on('message', (data) => {
      const text = data.toString();
      let json = null;
      try { json = JSON.parse(text); } catch { /* 非 JSON 帧 */ }
      out.frames.push({ text, json });
      if (json?.type === 'cu:grant-token' && !lingerTimer) lingerTimer = setTimeout(finish, lingerMs);
    });
    ws.on('unexpected-response', (_req, res) => { out.status = res.statusCode; finish(); });
    ws.on('error', (e) => { out.error = String(e?.message || e); if (!out.opened) finish(); });
    ws.on('close', (code) => { out.closeCode = code; finish(); });
  });
}
export const tokenFrames = (r) => r.frames.filter((f) => f.json?.type === 'cu:grant-token');
/** 取面板凭证;收不到就返回 undefined(由调用方用具体断言失败,而不是超时/抛错)。 */
export async function getToken(base) {
  return tokenFrames(await openWs(base))[0]?.json?.token;
}
export function expectValidToken(token, { soft = false, who = '' } = {}) {
  const shown = token === undefined ? 'undefined(服务端没发 cu:grant-token 帧)' : `${typeof token},长度 ${String(token).length}`;
  const ok = typeof token === 'string' && token.length >= 32;
  (soft ? expect.soft : expect)(ok, `${who}期望收到长度≥32 的字符串(cu:grant-token 帧里的 token),实际 ${shown}`).toBe(true);
  return ok;
}
