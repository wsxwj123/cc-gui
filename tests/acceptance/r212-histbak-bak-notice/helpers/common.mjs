// r212 验收套件的公共件:路径、造文件、HTTP 调用。只通过 HTTP 与页面观测被测系统,不 import 任何 server/ client/ 模块。
// 家目录一律是套件自己 .artifacts 下的假家目录;任何写文件、删文件的辅助都先核对路径落在 .artifacts 里面。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const suiteDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const art = (...p) => path.join(suiteDir, '.artifacts', ...p);
export const dataRoot = () => art('runtime-data');
export const mainHome = () => path.join(dataRoot(), 'home');
export const mainR = () => path.join(mainHome(), '.claude', 'projects');
export const manifestPath = () => art('fixture-manifest.json');

export class EnvironmentBlocked extends Error {
  constructor(m) { super(`ENVIRONMENT_BLOCKED: ${m}`); this.name = 'EnvironmentBlocked'; }
}
export function getRuntime() {
  const baseURL = process.env.BASE_URL;
  if (!baseURL) throw new EnvironmentBlocked('set BASE_URL (use run.sh)');
  const u = new URL(baseURL);
  const port = Number(u.port || 80);
  if (!['127.0.0.1', 'localhost'].includes(u.hostname)) throw new EnvironmentBlocked('BASE_URL must be loopback');
  if ([6677, 6689, 6710, 8788, 8789, 8798, 8799].includes(port) || port < 6700 || port > 6999) throw new EnvironmentBlocked(`port ${port} not allowed`);
  return { baseURL: u.toString().replace(/\/$/, ''), port };
}
export function backendUrl() {
  const b = process.env.R212_BACKEND_URL;
  if (!b) throw new EnvironmentBlocked('set R212_BACKEND_URL (use run.sh)');
  const port = Number(new URL(b).port);
  if (port !== 6909) throw new EnvironmentBlocked(`backend port ${port} is not this suite's (6909)`);
  return b;
}
export function fixtureManifest() {
  if (!fs.existsSync(manifestPath())) throw new EnvironmentBlocked(`missing ${manifestPath()}`);
  return JSON.parse(fs.readFileSync(manifestPath(), 'utf8'));
}

// ───────── 造文件 ─────────
/** 保险:任何改动只许发生在本套件 .artifacts 之内。 */
export function guard(p) {
  const root = fs.realpathSync(art()) + path.sep;
  let probe = path.resolve(p);
  while (!fs.existsSync(probe)) probe = path.dirname(probe);
  const real = path.join(fs.realpathSync(probe), path.relative(probe, path.resolve(p)));
  if (!(real + path.sep).startsWith(root) && real !== root.slice(0, -1)) throw new Error(`拒绝在套件目录之外动文件:${p}`);
  return p;
}
export const sidOf = (n) => `a2120000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const tok = (c) => c.repeat(24);
export const hb = (sid, ts, token) => `${sid}.jsonl.histbak-${ts}-${token}`;      // 现行形态
export const bakPlain = (sid) => `${sid}.jsonl.bak`;                               // 古早形态:不参与自动清理

/** 写一个文件:size 字节(内容可指定,不够补空格)、可设修改时间(毫秒,取整秒)。 */
export function putFile(dir, name, { size = 100, content, mtimeMs } = {}) {
  guard(dir);
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, name);
  const body = content ?? '';
  const buf = Buffer.alloc(size, 0x20);
  Buffer.from(body).copy(buf, 0, 0, size);
  if (Buffer.byteLength(body) > size) throw new Error(`内容 ${Buffer.byteLength(body)} 字节超过指定大小 ${size}`);
  if (size > 0 && body) buf[Math.min(size - 1, Buffer.byteLength(body))] = 0x0a;
  fs.writeFileSync(f, buf.subarray(0, size));
  if (mtimeMs !== undefined) { const s = Math.floor(mtimeMs / 1000); fs.utimesSync(f, s, s); }
  return f;
}
export const userLine = (text) => `${JSON.stringify({ type: 'user', message: { role: 'user', content: text } })}`;
/** 一份会话记录(只有一行用户消息),标题取这条。 */
export function putSession(dir, sid, text = 'R212 会话') {
  const body = `${JSON.stringify({ type: 'summary', summary: text, leafUuid: 'x' })}\n${userLine(text)}\n`;
  return putFile(dir, `${sid}.jsonl`, { size: Buffer.byteLength(body), content: body.slice(0, -1) });
}
export const exists = (p) => { try { fs.lstatSync(p); return true; } catch { return false; } };
export const names = (dir) => { try { return fs.readdirSync(dir).sort(); } catch { return null; } };
/** 目录里属于某个 sid 的备份文件名(现行 .histbak- 与古早 .bak;不含 .jsonl 本身)。 */
export const backupNamesOf = (dir, sid) => (names(dir) || []).filter((n) => n.startsWith(`${sid}.jsonl.histbak-`) || n.startsWith(`${sid}.jsonl.bak`));

/** 清掉主假家目录里的备份(用例之间互不依赖):动态目录 r212-dyn-* 整个删;其余目录里只删名字含 .jsonl.histbak- / .jsonl.bak 的文件。 */
export function wipeBackups() {
  const R = mainR();
  guard(R);
  for (const n of fs.readdirSync(R)) {
    const p = path.join(R, n);
    if (n.startsWith('r212-dyn-')) { fs.rmSync(guard(p), { recursive: true, force: true }); continue; }
    let st; try { st = fs.lstatSync(p); } catch { continue; }
    if (!st.isDirectory()) continue;
    for (const f of fs.readdirSync(p)) if (/\.jsonl\.(histbak-|bak)/.test(f)) fs.rmSync(guard(path.join(p, f)), { recursive: true, force: true });
  }
}
export const dynDir = (tag) => path.join(mainR(), `r212-dyn-${tag}`);

// ───────── HTTP ─────────
export async function api(method, urlPath, body, base = backendUrl()) {
  const init = { method, headers: {} };
  if (body !== undefined) { init.headers['content-type'] = 'application/json'; init.body = typeof body === 'string' ? body : JSON.stringify(body); }
  const res = await fetch(`${base}${urlPath}`, init);
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* 不是 JSON */ }
  return { status: res.status, json, text };
}
export const listBackups = () => api('GET', '/api/history-backups');
