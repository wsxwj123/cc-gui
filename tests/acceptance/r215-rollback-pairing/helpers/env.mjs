// r215-rollback-pairing 的运行环境与接口调用封装。
// 所有路径都来自 run.sh 导出的 R215_ROOT(系统临时目录的物理路径,不在项目目录树下);没设就直接报错,绝不落到真实家目录。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const BPORT = 6915; // 隔离后端
export const UPORT = 6916; // 假上游(与 strict.sb 里放行的端口一致)
export const SUITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const ROOT = process.env.R215_ROOT || '';
if (!ROOT) throw new Error('环境不满足:没有 R215_ROOT。请用 bash tests/acceptance/r215-rollback-pairing/run.sh 运行(它负责起隔离后端与临时家目录)');
export const HOME = path.join(ROOT, 'home');
export const WS = path.join(ROOT, 'ws');
export const PROJECTS = path.join(HOME, '.claude', 'projects');

export async function api(method, urlPath, body) {
  const init = { method, headers: {} };
  if (body !== undefined) { init.headers['content-type'] = 'application/json'; init.body = JSON.stringify(body); }
  const res = await fetch(`http://127.0.0.1:${BPORT}${urlPath}`, init);
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, json, text };
}

/** 一个用例一个上下文:记下该用例收到的全部响应原文,用例末尾统一核对「没有出现已删除的错误码」。 */
export function newCtx() {
  const texts = [];
  return {
    texts,
    async post(sid, op, body) { const r = await api('POST', `/api/sessions/${sid}/${op}`, body); texts.push(r.text); return r; },
    noUnverified() { return texts.filter((t) => t.includes('SESSION_COMPATIBILITY_UNVERIFIED')).length; },
  };
}

export const randId = () => crypto.randomUUID();
export function sessionPath(hash, sid) { return path.join(PROJECTS, hash, `${sid}.jsonl`); }
export function writeSession(hash, sid, text) {
  fs.mkdirSync(path.join(PROJECTS, hash), { recursive: true });
  fs.writeFileSync(sessionPath(hash, sid), text);
}
export function readSession(hash, sid) { return fs.readFileSync(sessionPath(hash, sid), 'utf8'); }
/** 同目录下该会话的回滚备份文件(<会话号>.jsonl.histbak-<毫秒>-<24 位十六进制>)。 */
export function backupsOf(hash, sid) {
  const dir = path.join(PROJECTS, hash);
  if (!fs.existsSync(dir)) return [];
  const re = new RegExp(`^${sid}\\.jsonl\\.histbak-\\d+-[0-9a-f]{24}$`);
  return fs.readdirSync(dir).filter((f) => re.test(f)).sort().map((f) => path.join(dir, f));
}
