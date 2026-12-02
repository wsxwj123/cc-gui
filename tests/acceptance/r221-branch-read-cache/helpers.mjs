// r221 用例的夹具与后端启停(只通过后端 HTTP 与会话文件交互,不 import 产品代码)。
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const REPO = process.env.R221_REPO || path.resolve(import.meta.dirname, '../../..');
export const PORT = Number(process.env.R221_PORT || 6935);
if ([6677, 6689, 6710, 8788, 8789, 8798, 8799].includes(PORT)) throw new Error(`拒绝端口 ${PORT}`);
export const BASE = `http://127.0.0.1:${PORT}`;

export function dirNameOf(realPath) { return realPath.replace(/[^A-Za-z0-9]/g, '-'); }

export function makeRoot() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r221-')));
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude-gui'), { recursive: true });
  fs.mkdirSync(path.join(root, 'ws'), { recursive: true });
  return { root, home };
}

// 起隔离后端,返回 { pid, stop() }。收尾只杀自己记录的 pid。
export async function startBackend(home, logFile) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^ANTHROPIC_/.test(k) || k === 'CLAUDE_CODE_OAUTH_TOKEN' || k === 'CGUI_ENABLE_LOCAL_ROUTES') continue;
    if (/^(http|https|all)_proxy$/i.test(k)) continue;
    env[k] = v;
  }
  Object.assign(env, {
    HOME: home, USERPROFILE: home, CU_TEST_HOME: home, PORT: String(PORT),
    CGUI_DISABLE_FILE_WATCHER: '1', NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
  });
  const log = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath,
    ['--import', path.join(REPO, 'tests/unit/q8-helpers/cu-preload.mjs'), path.join(REPO, 'server/index.js')],
    { cwd: REPO, env, stdio: ['ignore', log, log] });
  const pid = child.pid;
  let exited = false;
  child.on('exit', () => { exited = true; });
  const stop = async () => {
    if (exited) return;
    try { process.kill(pid, 'SIGTERM'); } catch {}
    for (let i = 0; i < 20 && !exited; i++) await new Promise((r) => setTimeout(r, 250));
    if (!exited) { try { process.kill(pid, 'SIGKILL'); } catch {} }
  };
  for (let i = 0; i < 240; i++) {
    if (exited) throw new Error(`后端提前退出,日志 ${logFile}`);
    try { const r = await fetch(`${BASE}/api/health`); if (r.status === 200) return { pid, stop }; } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  await stop();
  throw new Error(`后端 60 秒内未就绪,日志 ${logFile}`);
}

// ---- 会话记录 ----
let tsCounter = Date.parse('2026-01-01T00:00:00Z');
export function mkRec(role, label, parentUuid, cwd, text) {
  tsCounter += 1000;
  return { role, label, uuid: randomUUID(), parentUuid, cwd, ts: new Date(tsCounter).toISOString(), text: text ?? `${role === 'user' ? '问' : '答'} [[${label}]]` };
}
export function toLine(r, sessionId) {
  const base = { uuid: r.uuid, parentUuid: r.parentUuid, sessionId, cwd: r.cwd, timestamp: r.ts, isSidechain: false, userType: 'external', version: '2.1.331' };
  if (r.role === 'user') return JSON.stringify({ type: 'user', ...base, message: { role: 'user', content: r.text } });
  return JSON.stringify({ type: 'assistant', ...base, message: { id: `msg_${r.uuid.replace(/-/g, '').slice(0, 20)}`, type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: r.text }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } } });
}
export function writeSession(home, dirName, sessionId, recs) {
  const dir = path.join(home, '.claude', 'projects', dirName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${sessionId}.jsonl`), recs.map((r) => toLine(r, sessionId)).join('\n') + '\n');
}

// 场景:prefixTurns 轮普通问答(cwd=W) + B1 那一串;返回主文件记录、副本记录、期望的当前分支标签序列。
// mainCwdOnly=true 时全部记录 cwd 都是 W(没换过目录)。
export function buildScenario({ W, prefixTurns = 0, mainCwdOnly = false }) {
  const Wsub = path.join(W, 'sub');
  const prefix = [];
  let parent = null;
  for (let i = 0; i < prefixTurns; i++) {
    const n = String(i).padStart(3, '0');
    const q = mkRec('user', `p${n}q`, parent, W); const a = mkRec('assistant', `p${n}a`, q.uuid, W);
    prefix.push(q, a); parent = a.uuid;
  }
  const q1 = mkRec('user', 'q1', parent, W); const a1 = mkRec('assistant', 'a1', q1.uuid, W);
  const q2 = mkRec('user', 'q2', a1.uuid, W); const a2 = mkRec('assistant', 'a2', q2.uuid, W);
  const q3old = mkRec('user', 'q3old', a2.uuid, W); const a3old = mkRec('assistant', 'a3old', q3old.uuid, W);
  const subCwd = mainCwdOnly ? W : Wsub;
  const q3new = mkRec('user', 'q3new', a2.uuid, subCwd); const a3new = mkRec('assistant', 'a3new', q3new.uuid, subCwd);
  const head = [q1, a1, q2, a2];
  const main = [...prefix, ...head, q3old, a3old, q3new, a3new];
  const dq = mkRec('user', 'dupq', a2.uuid, W); const da = mkRec('assistant', 'dupa', dq.uuid, W);
  const dup = [...prefix, ...head, dq, da];
  const expected = [...prefix, q1, a1, q2, a2, q3new, a3new].map((r) => r.label);
  return { main, dup, expected };
}

// ---- 读历史 ----
export async function getHistory(sessionId, projectHash, limit, before) {
  let url = `${BASE}/api/sessions/${sessionId}/messages?projectHash=${encodeURIComponent(projectHash)}&limit=${limit}`;
  if (before !== undefined && before !== null) url += `&before=${before}`;
  const res = await fetch(url);
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch {}
  return { status: res.status, body, text };
}
export function labelsOf(messages) {
  return messages.map((m) => [...new Set((JSON.stringify(m).match(/\[\[([A-Za-z0-9-]+)\]\]/g) || []).map((s) => s.slice(2, -2)))].join('+') || null);
}
export function median(xs) { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; }

// ---- B3 大文件(流式写入) ----
export async function writeBigSession({ home, dirName, sessionId, mb, cwdMain, cwdSub }) {
  const dir = path.join(home, '.claude', 'projects', dirName);
  fs.mkdirSync(dir, { recursive: true });
  const ws = fs.createWriteStream(path.join(dir, `${sessionId}.jsonl`));
  const filler = 'lorem ipsum dolor sit amet '.repeat(Number(process.env.R221_B3_REPEAT || 100)); // 默认约 2.7KB
  const pairs = Math.ceil((mb * 1e6) / (filler.length + 700));
  const total = pairs * 2;
  let parent = null; let idx = 0; let tail = '';
  for (let i = 0; i < pairs; i++) {
    for (const role of ['user', 'assistant']) {
      const cwd = idx >= total - 10 ? cwdSub : cwdMain;
      const r = mkRec(role, `big${idx}`, parent, cwd, `${role} ${idx} [[big${idx}]] ${role === 'assistant' ? filler : 'q'}`);
      parent = r.uuid; idx++;
      if (!ws.write(toLine(r, sessionId) + '\n')) await once(ws, 'drain');
    }
  }
  ws.end(); await once(ws, 'finish');
  return { total, lastLabel: `big${total - 1}`, bytes: fs.statSync(path.join(dir, `${sessionId}.jsonl`)).size };
}
