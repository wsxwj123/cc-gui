// r220 验收套件的运行时守卫、路径、接口调用与夹具。
// 铁规:只连 127.0.0.1 上本套件自己的隔离后端(6993);只通过公开 HTTP 接口 / 页面 / 磁盘上的文件观测;
//       发 DELETE 之前必须先确认后端读的是本套件的隔离家目录(global-setup 里用探针会话验证)。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export class EnvironmentBlocked extends Error {
  constructor(message) { super(`ENVIRONMENT_BLOCKED: ${message}`); this.name = 'EnvironmentBlocked'; }
}
export const PAGE_PORT = 6994;
export const BACKEND_PORT = 6993;
const DENY = [6677, 6689, 6710, 8788, 8789, 8798, 8799];

const here = path.dirname(fileURLToPath(import.meta.url));
export const SUITE = path.resolve(here, '..');
export const WORKTREE = path.resolve(SUITE, '..', '..', '..');
export const suitePath = (...parts) => path.join(SUITE, ...parts);
export const dataRoot = () => suitePath('.artifacts', 'runtime-data');
export const homeDir = () => path.join(dataRoot(), 'home');
export const guiConfigDir = () => path.join(homeDir(), '.claude-gui');
export const claudeDir = () => path.join(homeDir(), '.claude');
export const projectsRoot = () => path.join(claudeDir(), 'projects');
export const sessionsRegDir = () => path.join(claudeDir(), 'sessions');
export const fakebinDir = () => suitePath('.artifacts', 'fakebin');
export const serverLogs = () => ['server.stdout.log', 'server.stderr.log'].map((n) => path.join(dataRoot(), n));

export function getRuntime() {
  const baseURL = process.env.BASE_URL;
  if (!baseURL) throw new EnvironmentBlocked('set BASE_URL to the isolated test instance (use run.sh)');
  const url = new URL(baseURL);
  if (!['127.0.0.1', 'localhost', '::1'].includes(url.hostname)) throw new EnvironmentBlocked('BASE_URL must be loopback');
  const port = Number(url.port || 80);
  if (DENY.includes(port)) throw new EnvironmentBlocked(`port ${port} is reserved`);
  if (port !== PAGE_PORT) throw new EnvironmentBlocked(`port ${port} is not this suite's page port (${PAGE_PORT})`);
  const bport = Number(process.env.R220_BACKEND_PORT || BACKEND_PORT);
  if (bport !== BACKEND_PORT) throw new EnvironmentBlocked(`R220_BACKEND_PORT=${bport} 不是本套件的后端端口 ${BACKEND_PORT}`);
  return { baseURL: url.toString().replace(/\/$/, ''), port, backend: `http://127.0.0.1:${bport}` };
}
const backend = () => `http://127.0.0.1:${BACKEND_PORT}`;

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
/** DELETE /api/sessions/<sid>?projectHash=<hash>(两段都按字面 encodeURIComponent 编码)。 */
export const del = (sid, hash) => api('DELETE', `/api/sessions/${encodeURIComponent(sid)}?projectHash=${encodeURIComponent(hash)}`);
export const addProject = (p) => api('PUT', '/api/settings', { _addProject: p });
export const listSessions = (hash) => api('GET', `/api/projects/${encodeURIComponent(hash)}/sessions`);
export const hasSession = (list, sid) => Array.isArray(list) && list.some((s) => s && s.sessionId === sid);

// ───────── 磁盘小工具(全部用 lstat,不跟随符号链接) ─────────
export const exists = (p) => { try { fs.lstatSync(p); return true; } catch { return false; } };
export const put = (file, content = 'x\n') => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); return file; };
export const readText = (p) => fs.readFileSync(p, 'utf8');
/** 整棵目录(不跟随链接)的快照:每项一行 "相对路径|类型|大小或链接目标|内容摘要",排序后返回,用来断言"一个字节都没动"。 */
export function snapshot(root) {
  const out = [];
  const walk = (abs, rel) => {
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) { out.push(`${rel}|l|${fs.readlinkSync(abs)}`); return; }
    if (st.isDirectory()) {
      out.push(`${rel}|d`);
      for (const n of fs.readdirSync(abs)) walk(path.join(abs, n), path.posix.join(rel, n));
      return;
    }
    out.push(`${rel}|f|${st.size}|${crypto.createHash('sha1').update(fs.readFileSync(abs)).digest('hex').slice(0, 12)}`);
  };
  if (exists(root)) walk(root, '.');
  return out.sort();
}
/** 递归放开权限(测完恢复,好让清理能删掉)。 */
export function chmodTree(root, dirMode = 0o755, fileMode = 0o644) {
  if (!exists(root)) return;
  const st = fs.lstatSync(root);
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    fs.chmodSync(root, dirMode);
    for (const n of fs.readdirSync(root)) chmodTree(path.join(root, n), dirMode, fileMode);
  } else fs.chmodSync(root, fileMode);
}

// ───────── 夹具目录(系统临时目录的物理路径下,自己新建,用完删) ─────────
export const tmpReal = () => fs.realpathSync(os.tmpdir());
export const uniqueTag = () => `${Date.now().toString(36).slice(-5)}${crypto.randomBytes(3).toString('hex')}`;
export function makeBase(tag) {
  const base = path.join(tmpReal(), `r220-${tag}`);
  fs.mkdirSync(base, { recursive: true });
  return base;
}
export const newSid = () => crypto.randomUUID();
/** 目录名换算(命令行规则):真实路径 → macOS NFC → 非字母数字换 '-' → 超 200 字符截断加校验码。 */
export function nameOfReal(real) {
  const s = process.platform === 'darwin' ? real.normalize('NFC') : real;
  const c = s.replace(/[^a-zA-Z0-9]/g, '-');
  if (c.length <= 200) return c;
  let h = 0;
  for (let i = 0; i < s.length; i += 1) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return `${c.slice(0, 200)}-${Math.abs(h).toString(36)}`;
}
export const nameOf = (p) => nameOfReal(fs.realpathSync.native(p));

/** 只删自己建的东西:base 必须在 <tmp 物理路径>/r220-* 下;hashes 是 projects 下的目录名;regIds 是 sessions 登记文件的编号。 */
export function cleanup({ base, hashes = [], regIds = [] } = {}) {
  if (base) {
    const prefix = path.join(tmpReal(), 'r220-');
    if (!base.startsWith(prefix)) throw new Error(`拒绝删除 ${base}:不是本套件在临时目录下建的 r220-* 目录`);
    chmodTree(base);
    fs.rmSync(base, { recursive: true, force: true });
  }
  for (const h of hashes) {
    if (!h || h === '.' || h.includes('/') || h.includes('..')) continue;
    const p = path.join(projectsRoot(), h);
    chmodTree(p);
    fs.rmSync(p, { recursive: true, force: true });
  }
  for (const id of regIds) fs.rmSync(path.join(sessionsRegDir(), `${id}.json`), { force: true });
}

/** 确认后端读的是本套件的隔离家目录(探针会话经接口列得出来)。发 DELETE 之前的硬门槛;失败抛 EnvironmentBlocked。 */
export async function assertBackendIsolated() {
  if (!path.resolve(projectsRoot()).startsWith(path.resolve(suitePath('.artifacts')) + path.sep)) throw new EnvironmentBlocked('家目录不在本套件 .artifacts 下');
  const tag = uniqueTag();
  const base = makeBase(`probe-${tag}`);
  const P = path.join(base, 'ws');
  fs.mkdirSync(P);
  const hash = nameOf(P);
  try {
    // 列表接口只列已登记工作区下、带 summary 与问答行的会话:登记一个临时工作区再放一条完整会话。
    const add = await addProject(P);
    if (add.status !== 200) throw new EnvironmentBlocked(`探针:添加工作区失败(HTTP ${add.status})`);
    const { sid } = seedPageSession(hash, P, `probe${tag}`);
    const r = await listSessions(hash);
    if (r.status !== 200 || !hasSession(r.body, sid)) throw new EnvironmentBlocked(`探针会话没经后端列出来(HTTP ${r.status}):后端读的不是本套件的隔离家目录,拒绝继续`);
  } finally { cleanup({ base, hashes: [hash] }); }
}

// ───────── git 主仓库 + 工作树(各自对应一个 projects 目录名) ─────────
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'r220', GIT_AUTHOR_EMAIL: 'r220@example.invalid', GIT_COMMITTER_NAME: 'r220', GIT_COMMITTER_EMAIL: 'r220@example.invalid' };
const git = (cwd, args) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, env: GIT_ENV, stdio: 'pipe' });
/** 在 base 下建主仓库 main 与工作树 wt,返回 { main, wt, hashMain, hashWt }。 */
export function makeRepoWithWorktree(base) {
  const main = path.join(base, 'main');
  const wt = path.join(base, 'wt');
  fs.mkdirSync(main, { recursive: true });
  git(main, ['init', '-q', '-b', 'master']);
  fs.writeFileSync(path.join(main, 'a.txt'), 'a\n');
  git(main, ['add', 'a.txt']);
  git(main, ['commit', '-q', '-m', 'init']);
  git(main, ['worktree', 'add', '-q', '-b', 'r220-wt', wt]);
  return { main, wt, hashMain: nameOf(main), hashWt: nameOf(wt) };
}

// ───────── 页面用的会话夹具:带 summary 行与一问一答,侧栏才列得出来 ─────────
export const qLabel = (tag) => `R220Q-${tag}`;
export function seedPageSession(hash, cwd, tag) {
  const sid = newSid();
  const base = { isSidechain: false, userType: 'external', entrypoint: 'cli', cwd, sessionId: sid, version: '2.1.331', gitBranch: '' };
  const uq = newSid();
  const ua = newSid();
  const lines = [
    { type: 'summary', summary: `R220SUM-${tag}`, leafUuid: newSid() },
    { ...base, parentUuid: null, promptId: newSid(), type: 'user', message: { role: 'user', content: qLabel(tag) }, uuid: uq, timestamp: '2026-11-30T09:00:01.000Z', permissionMode: 'default' },
    { ...base, parentUuid: uq, type: 'assistant', uuid: ua, timestamp: '2026-11-30T09:00:02.000Z', requestId: `req_${ua}`,
      message: { model: 'claude-sonnet-4-6', id: `r220_${ua}`, type: 'message', role: 'assistant', content: [{ type: 'text', text: `R220A-${tag}` }], stop_reason: 'end_turn', stop_sequence: null,
        usage: { input_tokens: 120, output_tokens: 34, cache_read_input_tokens: 5120, cache_creation_input_tokens: 340 } } },
  ];
  const file = path.join(projectsRoot(), hash, `${sid}.jsonl`);
  put(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  return { sid, file, dir: path.join(projectsRoot(), hash) };
}
/** 给会话放一整套附属目录(子代理记录、另存的工具输出、标题文件),返回目录路径。 */
export function seedAttachDir(hashDir, sid) {
  const d = path.join(hashDir, sid);
  put(path.join(d, 'subagents', 'agent-a1.jsonl'), '{"type":"user"}\n');
  put(path.join(d, 'tool-results', 'out-1.txt'), 'BIG TOOL OUTPUT\n');
  put(path.join(d, 'custom-title.json'), '{"title":"t"}\n');
  return d;
}
