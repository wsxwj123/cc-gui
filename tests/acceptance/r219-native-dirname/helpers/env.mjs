// r219 验收套件的运行时守卫、路径、接口调用与夹具(全部落在本套件 .artifacts/runtime-data 与系统临时目录的物理路径下)。
// 铁规:只连 127.0.0.1 上本套件自己的隔离后端(6917);只通过公开 HTTP 接口 / WebSocket / 页面 / 磁盘上的文件观测。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export class EnvironmentBlocked extends Error {
  constructor(message) { super(`ENVIRONMENT_BLOCKED: ${message}`); this.name = 'EnvironmentBlocked'; }
}
export const PAGE_PORT = 6918;
export const BACKEND_PORT = 6917;
const DENY = [6677, 6689, 6710, 8788, 8789, 8798, 8799];

const here = path.dirname(fileURLToPath(import.meta.url));
export const SUITE = path.resolve(here, '..');
export const WORKTREE = path.resolve(SUITE, '..', '..', '..');
export const suitePath = (...parts) => path.join(SUITE, ...parts);
export const dataRoot = () => suitePath('.artifacts', 'runtime-data');
export const homeDir = () => path.join(dataRoot(), 'home');
export const guiConfigDir = () => path.join(homeDir(), '.claude-gui');
export const projectsRoot = () => path.join(homeDir(), '.claude', 'projects');
export const fakebinDir = () => suitePath('.artifacts', 'fakebin');
export const fakeCtlDir = () => path.join(homeDir(), 'fake-claude');
export const FAKE_CLAUDE = path.join(here, 'fake-claude.mjs');

export function getRuntime() {
  const baseURL = process.env.BASE_URL;
  if (!baseURL) throw new EnvironmentBlocked('set BASE_URL to the isolated test instance (use run.sh)');
  const url = new URL(baseURL);
  if (!['127.0.0.1', 'localhost', '::1'].includes(url.hostname)) throw new EnvironmentBlocked('BASE_URL must be loopback');
  const port = Number(url.port || 80);
  if (DENY.includes(port)) throw new EnvironmentBlocked(`port ${port} is reserved`);
  if (port !== PAGE_PORT) throw new EnvironmentBlocked(`port ${port} is not this suite's page port (${PAGE_PORT})`);
  const bport = Number(process.env.R219_BACKEND_PORT || BACKEND_PORT);
  if (bport !== BACKEND_PORT) throw new EnvironmentBlocked(`R219_BACKEND_PORT=${bport} 不是本套件的后端端口 ${BACKEND_PORT}`);
  return { baseURL: url.toString().replace(/\/$/, ''), port, backend: `http://127.0.0.1:${bport}` };
}
const backend = () => `http://127.0.0.1:${BACKEND_PORT}`;
export const wsUrl = () => `ws://127.0.0.1:${BACKEND_PORT}/ws`;

/** 直连本套件隔离后端。返回 { status, body, text }(非 JSON 时 body = null)。 */
export async function api(method, urlPath, body) {
  const res = await fetch(`${backend()}${urlPath}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed = null; try { parsed = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, body: parsed, text };
}
export const addProject = (p, extra = {}) => api('PUT', '/api/settings', { _addProject: p, ...extra });
export const listProjects = () => api('GET', '/api/projects');
export const listSessions = (hash) => api('GET', `/api/projects/${encodeURIComponent(hash)}/sessions`);
export const readMessages = (sid, hash) => api('GET', `/api/sessions/${sid}/messages?projectHash=${encodeURIComponent(hash)}`);
export const memoryList = (cwd) => api('GET', `/api/memory/entries?cwd=${encodeURIComponent(cwd)}`);

/** 会话列表里有没有这条会话(列表项的会话编号字段为 sessionId,实测)。 */
export const hasSession = (list, sid) => Array.isArray(list) && list.some((s) => s && s.sessionId === sid);
export const sessionIds = (list) => (Array.isArray(list) ? list.map((s) => s && s.sessionId) : null);

// ───────── 夹具目录(系统临时目录的物理路径下,自己新建,用完删) ─────────
export const tmpReal = () => fs.realpathSync(os.tmpdir());
export const uniqueTag = () => `${Date.now().toString(36).slice(-5)}${crypto.randomBytes(3).toString('hex')}`;
/** 新建 <tmp 物理路径>/r219-<tag>,返回它的路径。 */
export function makeBase(tag) {
  const base = path.join(tmpReal(), `r219-${tag}`);
  fs.mkdirSync(base, { recursive: true });
  return base;
}
/** 在 base 下建一串很长的目录,使整条路径长度约 215 字符(换算后超过 200 字符、旧名仍不超过文件名上限 255)。返回这个公共前缀目录。 */
export function makeLongStem(base) {
  let cur = base;
  while (cur.length < 215) {
    const room = Math.min(60, 215 - cur.length - 1);
    cur = path.join(cur, 'q'.repeat(Math.max(1, room)));
  }
  fs.mkdirSync(cur, { recursive: true });
  return cur;
}

/** 删掉自己建的夹具目录与它登记在隔离家目录里的项目目录;路径不在 <tmp>/r219-* 与 projects 之下一律拒删。 */
export function cleanup(base, hashes = []) {
  const prefix = path.join(tmpReal(), 'r219-');
  if (base) {
    if (!base.startsWith(prefix)) throw new Error(`拒绝删除 ${base}:不是本套件在临时目录下建的 r219-* 目录`);
    fs.rmSync(base, { recursive: true, force: true });
  }
  for (const h of hashes) {
    if (!h || h.includes('/')) continue;
    fs.rmSync(path.join(projectsRoot(), h), { recursive: true, force: true });
  }
}

// ───────── 会话记录夹具:形态照真实命令行 2.1.331(提问行 type:user + 回复记录 type:assistant 串成链) ─────────
export const qLabel = (tag) => `R219Q-${tag}`;
export const aLabel = (tag) => `R219A-${tag}`;
const USAGE = { input_tokens: 120, output_tokens: 34, cache_read_input_tokens: 5120, cache_creation_input_tokens: 340 };
/** 在 projects/<hash>/ 下写一条一问一答的会话,记录里的 cwd = cwd。返回 { sid, file }。 */
export function seedSession(hash, cwd, tag) {
  const sid = crypto.randomUUID();
  const base = { isSidechain: false, userType: 'external', entrypoint: 'cli', cwd, sessionId: sid, version: '2.1.331', gitBranch: '' };
  const uq = crypto.randomUUID();
  const ua = crypto.randomUUID();
  const lines = [
    // 带 summary 行:没有它,会话列表接口不列出这条会话(实测,与目录名无关)。
    { type: 'summary', summary: `R219SUM-${tag}`, leafUuid: crypto.randomUUID() },
    { ...base, parentUuid: null, promptId: crypto.randomUUID(), type: 'user', message: { role: 'user', content: qLabel(tag) }, uuid: uq, timestamp: '2026-11-30T09:00:01.000Z', permissionMode: 'default' },
    { ...base, parentUuid: uq, type: 'assistant', uuid: ua, timestamp: '2026-11-30T09:00:02.000Z', requestId: `req_${ua}`,
      message: { model: 'claude-sonnet-4-6', id: `r219_hist_${ua}`, type: 'message', role: 'assistant', content: [{ type: 'text', text: aLabel(tag) }], stop_reason: 'end_turn', stop_sequence: null, usage: USAGE } },
  ];
  const dir = path.join(projectsRoot(), hash);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sid}.jsonl`);
  fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  return { sid, file };
}
