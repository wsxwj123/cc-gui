#!/usr/bin/env node
// r223-native-queue 夹具:全部落在本套件 .artifacts/runtime-data 与系统临时目录物理路径下,不读用户 profile。
// 每个用例自己建一个全新工作区(<tmp 物理路径>/r223-ws-<标记>)与一条会话(会话号 = crypto.randomUUID())。
// 会话记录目录名 = 工作目录把非字母数字全换成 "-"。建过的工作区记在 .artifacts/ws-list.txt,由 global-teardown 删。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pretrustWorkspace } from '../../pretrust.mjs';

const suiteDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const WORKTREE = path.resolve(suiteDir, '..', '..', '..');
export const suitePath = (...p) => path.join(suiteDir, ...p);
export const dataRoot = () => suitePath('.artifacts', 'runtime-data');
export const homeDir = () => path.join(dataRoot(), 'home');
export const guiConfigDir = () => path.join(homeDir(), '.claude-gui');
export const fakebinDir = () => suitePath('.artifacts', 'fakebin');
export const fakeCtlDir = () => path.join(homeDir(), 'fake-claude');
export const manifestPath = () => suitePath('.artifacts', 'fixture-manifest.json');
export const wsListPath = () => suitePath('.artifacts', 'ws-list.txt');
export const regDir = () => path.join(homeDir(), '.claude', 'sessions');
export const encodeProjectDir = (cwd) => cwd.replace(/[^a-zA-Z0-9]/g, '-');
export const uniqueTag = () => `${Date.now().toString(36).slice(-5)}${crypto.randomBytes(3).toString('hex')}`;
export const rid = () => crypto.randomUUID();
export const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
export const ISO = (min, sec = 0) => new Date(Date.UTC(2026, 10, 28, 9, min, sec)).toISOString();
const USAGE = { input_tokens: 120, output_tokens: 34, cache_read_input_tokens: 5120, cache_creation_input_tokens: 340 };

export function writeScenario(scenario) {
  fs.mkdirSync(fakeCtlDir(), { recursive: true });
  fs.writeFileSync(path.join(fakeCtlDir(), 'scenario.json'), `${JSON.stringify(scenario)}\n`);
}
const readJsonl = (file) => { try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
/** 假命令行的日志(按工作目录名分开):标准输入消息 / 启动 / 控制请求 / 每轮批次。 */
export const stdinLog = (ws) => readJsonl(path.join(fakeCtlDir(), `stdin-${ws}.jsonl`));
export const launchLog = (ws) => readJsonl(path.join(fakeCtlDir(), `launch-${ws}.jsonl`));
export const controlLog = (ws) => readJsonl(path.join(fakeCtlDir(), `control-${ws}.jsonl`));
export const turnLog = (ws) => readJsonl(path.join(fakeCtlDir(), `turn-${ws}.jsonl`));

export function makeBuilders(base) {
  const user = (uuid, parent, text, ts, extra = {}) => ({ ...base, parentUuid: parent, promptId: rid(), type: 'user', message: { role: 'user', content: text }, uuid, timestamp: ts, permissionMode: 'default', ...extra });
  const asst = (uuid, parent, text, ts) => ({ ...base, parentUuid: parent, type: 'assistant', uuid, timestamp: ts, requestId: `req_${uuid}`, message: { model: 'claude-sonnet-4-6', id: `msg_${uuid}`, type: 'message', role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage: USAGE } });
  const att = (uuid, parent, source, text, ts) => ({ ...base, parentUuid: parent, type: 'attachment', uuid, timestamp: ts, attachment: { type: 'queued_command', prompt: text, source_uuid: source } });
  const qop = (operation, ts, extra = {}) => ({ type: 'queue-operation', operation, timestamp: ts, sessionId: base.sessionId, ...extra });
  return { user, asst, att, qop };
}

/** 现建一个全新工作区 + 一条会话。opt = { lines(ctx) => 记录数组, sid }。默认历史一轮(u0 → a0,回复「R223 历史回复。」)。 */
export function seedSession(tag, opt = {}) {
  const sid = opt.sid || rid();
  const marker = `R223H${tag}`;
  const cwd = path.join(fs.realpathSync(os.tmpdir()), `r223-ws-${tag}`);
  fs.mkdirSync(cwd, { recursive: true });
  pretrustWorkspace(homeDir(), cwd); // r249c:工作区登记为已信任(后端已在运行,假命令行的 workspace-trust 读这份记录)
  fs.appendFileSync(wsListPath(), `${cwd}\n`);
  fs.writeFileSync(path.join(cwd, 'note.txt'), 'v0\n');
  const base = { isSidechain: false, userType: 'external', entrypoint: 'cli', cwd, sessionId: sid, version: '2.1.334', gitBranch: '' };
  const u0 = rid(); const a0 = rid();
  const ctx = { sid, marker, tag, workspace: cwd, workspaceName: `r223-ws-${tag}`, base, u0, a0, hash: encodeProjectDir(cwd), mk: makeBuilders(base) };
  const recs = opt.lines ? opt.lines(ctx) : [
    { type: 'summary', summary: `${marker} 夹具会话`, leafUuid: a0 },
    ctx.mk.user(u0, null, `${marker} 历史第 1 条`, ISO(1)),
    ctx.mk.asst(a0, u0, 'R223 历史回复。', ISO(1, 1)),
  ];
  const dir = path.join(homeDir(), '.claude', 'projects', ctx.hash);
  ctx.file = path.join(dir, `${sid}.jsonl`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(ctx.file, `${recs.map((l) => JSON.stringify(l)).join('\n')}\n`);
  ctx.dir = dir;
  return ctx;
}
export const readFile = (ctx) => fs.readFileSync(ctx.file, 'utf8');
export const recordsOf = (ctx) => readFile(ctx).split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
/** 把会话文件的修改时刻拨到 ageMs 之前(满足「会话安静」的第三条)。 */
export function ageFile(ctx, ageMs = 60_000) { const t = new Date(Date.now() - ageMs); fs.utimesSync(ctx.file, t, t); }

// ───────────────────────── 命令行登记(夹具留下「命令行还在干活」) ─────────────────────────
const holders = [];
/** 起一个只睡觉的进程当「活着的命令行」,在登记目录写 <pid>.json。startedAt 可覆盖;extra 覆盖字段。返回 { pid, stop }。 */
export function plantRegistration(sessionId, { startedAt, omitStartedAt, stringStartedAt, padBytes } = {}) {
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},300000)'], { stdio: 'ignore' });
  holders.push(child);
  fs.mkdirSync(regDir(), { recursive: true });
  const file = path.join(regDir(), `${child.pid}.json`);
  const rec = { pid: child.pid, sessionId, startedAt: startedAt ?? Date.now() };
  if (omitStartedAt) delete rec.startedAt;
  if (stringStartedAt) rec.startedAt = 'yesterday';
  if (padBytes) rec.pad = 'x'.repeat(padBytes); // 把单个登记文件撑大(超过 64KB 的用例)
  fs.writeFileSync(file, JSON.stringify(rec));
  return { pid: child.pid, file, stop() { try { child.kill('SIGKILL'); } catch { /* 已退出 */ } try { fs.unlinkSync(file); } catch { /* 已删 */ } } };
}
/** 在登记目录里放 n 个陈旧登记:文件名是不可能存活的进程号(超过系统进程号上限),会话编号都指向 sessionId。stop() 只删自己建的文件。 */
export function plantStaleRegistrations(sessionId, n) {
  fs.mkdirSync(regDir(), { recursive: true });
  const files = [];
  for (let i = 0; i < n; i += 1) {
    const pid = 3_000_000 + i;
    const file = path.join(regDir(), `${pid}.json`);
    fs.writeFileSync(file, JSON.stringify({ pid, sessionId, startedAt: Date.now() }));
    files.push(file);
  }
  return { files, stop() { for (const f of files) { try { fs.unlinkSync(f); } catch { /* 已删 */ } } } };
}
/** 登记指向一个已经退出的进程号(模拟登记残留)。 */
export async function plantDeadRegistration(sessionId) {
  const child = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
  const pid = child.pid;
  await new Promise((r) => child.on('exit', r));
  const file = path.join(regDir(), `${pid}.json`);
  fs.mkdirSync(regDir(), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ pid, sessionId, startedAt: Date.now() }));
  return { pid, file, stop() { try { fs.unlinkSync(file); } catch { /* 已删 */ } } };
}
export function stopAllHolders() { for (const h of holders.splice(0)) { try { h.kill('SIGKILL'); } catch { /* 已退出 */ } } }
/** 一棵目录里全部文件的 {相对路径: sha256},用来断言「逐字节不变」。 */
export function treeDigest(dir) {
  const out = {};
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else out[path.relative(dir, f)] = crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex'); } };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

// ───────────────────────── 后端启停(只结束自己记录的 pid) ─────────────────────────
export const backendPidFile = () => suitePath('.artifacts', 'backend.pid');
export const serverLogs = () => ['server.stdout.log', 'server.stderr.log'].map((n) => { try { return fs.readFileSync(path.join(dataRoot(), n), 'utf8'); } catch { return ''; } }).join('\n');
export const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
let ownedChild = null;
/** 给当前后端发信号并等它退出,再用 start-backend.sh 起一个新的(本用例自己的子进程,记进 pids)。返回 { exitCode, signal, owned, logBefore }。 */
export async function restartBackend(signal = 'SIGTERM') {
  const pid = Number(fs.readFileSync(backendPidFile(), 'utf8').trim());
  const logBefore = serverLogs().length;
  let exit = { code: null, signal: null };
  const exited = ownedChild && ownedChild.pid === pid ? new Promise((r) => ownedChild.once('exit', (code, sig) => { exit = { code, signal: sig }; r(); })) : null;
  const owned = Boolean(exited);
  process.kill(pid, signal);
  const t0 = Date.now();
  while (alive(pid) && Date.now() - t0 < 20_000) await sleepMs(100);
  if (alive(pid)) throw new Error(`后端 ${pid} 收到 ${signal} 后 20 秒内没退出`);
  if (exited) await exited;
  const child = spawn('bash', [suitePath('.artifacts', 'start-backend.sh')], { stdio: 'ignore' });
  ownedChild = child;
  fs.writeFileSync(backendPidFile(), `${child.pid}\n`);
  fs.appendFileSync(suitePath('.artifacts', 'pids'), `backend-restart ${child.pid}\n`);
  const t1 = Date.now();
  for (;;) {
    try { const r = await fetch(`http://127.0.0.1:${process.env.R223_BACKEND_PORT || 6989}/api/health`); if (r.ok) break; } catch { /* 还没起来 */ }
    if (Date.now() - t1 > 40_000) throw new Error('重启后的后端 40 秒内没起来');
    await sleepMs(300);
  }
  return { exitCode: exit.code, signal: exit.signal, owned, logBefore };
}

function ensureFixtures() {
  fs.mkdirSync(fakeCtlDir(), { recursive: true });
  fs.mkdirSync(guiConfigDir(), { recursive: true });
  const version = JSON.parse(fs.readFileSync(path.join(WORKTREE, 'package.json'), 'utf8')).version;
  fs.writeFileSync(path.join(guiConfigDir(), 'prefs.json'), `${JSON.stringify({ releaseNotesSeen: version })}\n`);
  fs.writeFileSync(path.join(guiConfigDir(), 'permission-guide-shown.flag'), `${new Date().toISOString()}\n`);
  fs.writeFileSync(path.join(guiConfigDir(), 'network.json'), JSON.stringify({ host: '127.0.0.1' }));
  fs.mkdirSync(fakebinDir(), { recursive: true });
  const shim = path.join(fakebinDir(), 'claude');
  fs.writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${path.join(suiteDir, 'helpers', 'fake-claude.mjs')}" "$@"\n`);
  fs.chmodSync(shim, 0o755);
  const seed = seedSession('seed');
  writeScenario({});
  const manifest = { dataRoot: dataRoot(), seed: { sid: seed.sid, marker: seed.marker } };
  fs.writeFileSync(manifestPath(), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) process.stdout.write(`${JSON.stringify(ensureFixtures(), null, 2)}\n`);
