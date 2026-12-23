#!/usr/bin/env node
// r250 T2 —— 运行时管理(cu-runtime.js):单实例锁、短号/端点/长度、派生参数与环境变量、
// 清单/策略/pid 文件与权限、残留套接字清理、就绪超时失败清理、去抖合并与重启中转待办、
// 全局串行、重连、SIGKILL 升级、停止/卸载/会话结束清理、cleanupStale、recheck 比对。
// 假驱动是临时目录里的 Node 脚本(仅 --version/serve),绝不启动真实驱动、不碰真实 ~/.claude-gui。
// 跑法:node tests/unit/check-r250-cu-runtime.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import {
  CuRuntimeManager, CuRuntimeError, RESTART_REASONS, acquireDirLock, checkSocketPathLength,
  evaluateLockOwner, inspectDirLock, readLockFile, releaseDirLock, runtimeLockedError,
  runtimeFilePaths, shortSessionId, socketPathFor,
} from '../../server/computer-use/cu-runtime.js';

let passed = 0;
let failed = 0;
async function check(id, title, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`ok   ${id} ${title}`);
  } catch (e) {
    failed += 1;
    console.log(`FAIL ${id} ${title}\n     ${e.stack ? e.stack.split('\n').slice(0, 3).join('\n     ') : e.message}`);
  }
}

// 短路径临时目录(macOS 套接字路径须短于 104 字节)
const base = mkdtempSync('/tmp/cu-rt-');
const logFile = join(base, 'driver.log');
// r250 安全修复(第 2 轮):驱动环境不再透传 CUA_ 前缀键;假驱动的日志路径与行为开关由测试脚本直接
// 写死在假驱动源码 / 同目录控制文件里(生产白名单不为此留键)。
const ctlFile = join(base, 'driver-control.json');
writeFileSync(ctlFile, '{}');
const driverPath = join(base, 'fake-cua-driver');
const FAKE_DRIVER = `#!/usr/bin/env node
import fs from "node:fs";
import net from "node:net";
const args = process.argv.slice(2);
const logFile = ${JSON.stringify(logFile)};
const ctlFile = ${JSON.stringify(ctlFile)};
const ctl = (() => { try { return JSON.parse(fs.readFileSync(ctlFile, "utf8")); } catch { return {}; } })();
function log(event, extra) {
  if (!logFile) return;
  try { fs.appendFileSync(logFile, JSON.stringify(Object.assign({ event, pid: process.pid, t: Date.now() }, extra || {})) + "\\n"); } catch {}
}
if (args[0] === "--version") {
  process.stdout.write("cua-driver 0.76.7\\n");
  process.exit(0);
}
if (args[0] === "serve") {
  const get = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null; };
  const socket = get("--socket");
  const socketExisted = socket ? fs.existsSync(socket) : null;
  const env = {};
  for (const k of Object.keys(process.env)) if (k.startsWith("CUA_")) env[k] = process.env[k];
  log("start", { argv: args, socket, socketExisted, env });
  const ignoreTerm = ctl.ignoreSigterm === true;
  process.on("SIGTERM", () => {
    log("sigterm", { ignored: ignoreTerm, socket });
    if (ignoreTerm) return;
    process.exit(143);
  });
  if (ctl.noListen === true) { setInterval(() => {}, 1000); } else {
    const srv = net.createServer((c) => { c.on("error", () => {}); c.end(); });
    srv.on("error", (e) => { log("listen-error", { socket, message: e.message }); process.exit(2); });
    srv.listen(socket, () => log("listening", { socket }));
  }
  if (args[0] !== "serve") process.exit(9);
} else {
  process.exit(9);
}
`;
writeFileSync(driverPath, FAKE_DRIVER, { mode: 0o755 });
chmodSync(driverPath, 0o755);
const driver = { path: driverPath, source: 'override', version: '0.76.7', expectedVersion: '0.76.7', versionMismatch: false, invalidReason: null };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readEvents(filter = {}) {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    .filter((e) => Object.keys(filter).every((k) => e[k] === filter[k]));
}
function startsFor(socket) { return readEvents({ event: 'start', socket }); }
async function waitFor(pred, timeoutMs = 3000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (pred()) return true;
    await sleep(10);
  }
  return pred();
}
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return Boolean(e && e.code === 'EPERM'); }
}
async function waitDead(pid, timeoutMs = 2000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) { if (!alive(pid)) return true; await sleep(10); }
  return !alive(pid);
}

const helpers = [];
const managers = [];
let rtSeq = 0;
function freshRt() {
  rtSeq += 1;
  return join(base, `t${rtSeq}`, 'rt');
}
function makeManager(extra = {}) {
  const logs = [];
  const rt = extra.runtimeDir || freshRt();
  const mgr = new CuRuntimeManager({
    runtimeDir: rt, platform: 'darwin', driver, logger: (l) => logs.push(l),
    hostBundleId: 'com.test.host', port: 7788,
    ...extra,
  });
  managers.push(mgr);
  return { mgr, logs, rt };
}
function spawnHelper() {
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], { stdio: 'ignore' });
  helpers.push(child);
  return child;
}

async function main() {
  await check('R01', '短号=sha256 前 12 位;macOS 套接字/Windows 管道;长度上限 103;冲突追加 -<4位hex>;同会话共用运行时', async () => {
    const sid = 'session-abc';
    const short = createHash('sha256').update(sid).digest('hex').slice(0, 12);
    assert.equal(shortSessionId(sid), short);
    assert.equal(socketPathFor('/tmp/r', 'abc', 'darwin'), '/tmp/r/s/abc.sock');
    assert.equal(socketPathFor('/tmp/r', 'abc', 'win32'), '\\\\.\\pipe\\ccgui-cu-abc');
    const paths = runtimeFilePaths('/tmp/r', 'abc-ab12', 'darwin');
    assert.equal(paths.socket, '/tmp/r/s/abc-ab12.sock');
    assert.equal(paths.pidPath, '/tmp/r/s/abc-ab12.pid');
    assert.equal(paths.manifestPath, '/tmp/r/s/abc-ab12.manifest.yaml');
    assert.equal(paths.policyPath, '/tmp/r/s/abc-ab12.policy.yaml');
    assert.equal(runtimeFilePaths('/tmp/r', 'abc', 'win32').socketFile, null);
    assert.equal(checkSocketPathLength('/' + 'a'.repeat(102), 'darwin').ok, true);
    assert.equal(checkSocketPathLength('/' + 'a'.repeat(103), 'darwin').ok, false);

    const { mgr, rt } = makeManager({ randomHex: () => 'ab12' });
    // 占位:另一会话的短号已有一个存活 pid 记录
    const sDir = join(rt, 's');
    mkdirSync(sDir, { recursive: true, mode: 0o700 });
    const otherPidPath = join(sDir, `${short}.pid`);
    writeFileSync(otherPidPath, JSON.stringify({
      pid: process.pid, exe: driverPath, startedAt: new Date().toISOString(),
      sessionId: 'other-session', backendPid: process.pid, backendStartedAt: new Date().toISOString(),
    }));
    const desc = await mgr.ensureRuntime(sid);
    assert.ok(desc.socket.endsWith(`/s/${short}-ab12.sock`), `应追加后缀: ${desc.socket}`);
    assert.equal(mgr.getSocket(sid), desc.socket);
    assert.equal(existsSync(otherPidPath), true, '不应删除别的会话记录');
    const again = await mgr.ensureRuntime(sid);
    assert.equal(again.pid, desc.pid, '同会话复用同一运行时');
    assert.equal(startsFor(desc.socket).length, 1);
    assert.equal(mgr.getRuntimes().length, 1);
    assert.equal(mgr.getRuntimes()[0].socket, desc.socket);
    await mgr.stopSession(sid);
    assert.equal(existsSync(desc.socket), false);
    assert.equal(mgr.getRuntimes().length, 0);
    assert.equal(mgr.getSocket(sid), null);
  });

  await check('R02', '单实例锁:O_EXCL 创建/权限/字段、存活锁主不接管、陈旧取回、pid 复用、本进程未持有视为陈旧、释放删锁、CU_RUNTIME_LOCKED', async () => {
    const rt = freshRt();
    const iso = '2026-06-01T00:00:00.000Z';
    const oldStart = Date.parse(iso) - 5000;
    const r1 = acquireDirLock({ runtimeDir: rt, pid: 111, port: 8787, startedAt: iso, selfPid: 9999, isAlive: () => true, getStartTime: () => oldStart });
    assert.equal(r1.acquired, true);
    const lockPath = join(rt, 'lock');
    assert.deepEqual(JSON.parse(readFileSync(lockPath, 'utf8')), { pid: 111, port: 8787, startedAt: iso });
    assert.equal(statSync(lockPath).mode & 0o777, 0o600);
    assert.equal(statSync(rt).mode & 0o777, 0o700);
    const r2 = acquireDirLock({ runtimeDir: rt, pid: 222, port: 8788, startedAt: iso, selfPid: 9999, isAlive: () => true, getStartTime: () => oldStart });
    assert.equal(r2.acquired, false);
    assert.equal(r2.locked, true);
    assert.deepEqual(r2.lock, { pid: 111, port: 8787, startedAt: iso });
    const lock = readLockFile(rt).lock;
    assert.equal(evaluateLockOwner(lock, { selfPid: 111, isAlive: () => true, getStartTime: () => oldStart }), 'stale');
    assert.equal(evaluateLockOwner(lock, { selfPid: 9999, isAlive: () => false }), 'stale');
    assert.equal(evaluateLockOwner(lock, { selfPid: 9999, isAlive: () => true, getStartTime: () => Date.parse(iso) + 10000 }), 'stale');
    assert.equal(evaluateLockOwner(lock, { selfPid: 9999, isAlive: () => true, getStartTime: () => oldStart }), 'alive');
    assert.equal(r1.release(), true);
    assert.equal(existsSync(lockPath), false);

    // 陈旧锁(锁主已死)→ 接管
    writeFileSync(lockPath, JSON.stringify({ pid: 333, port: 1, startedAt: iso }));
    const r3 = acquireDirLock({ runtimeDir: rt, pid: 444, port: 8789, startedAt: iso, selfPid: 9999, isAlive: () => false });
    assert.equal(r3.acquired, true);
    assert.equal(r3.lock.pid, 444);
    assert.equal(r3.release(), true);

    // 本进程 pid 但不在持有表(自身上一次运行遗留)→ 陈旧
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, port: 1, startedAt: iso }));
    assert.equal(inspectDirLock(rt, { isAlive: () => true }).status, 'stale');
    const r4 = acquireDirLock({ runtimeDir: rt, pid: 555, port: 8790, startedAt: iso, isAlive: () => true });
    assert.equal(r4.acquired, true);
    // 同进程(同 pid)再次获取 → 视为已持有
    const r5 = acquireDirLock({ runtimeDir: rt, pid: 555, port: 8790, startedAt: iso });
    assert.equal(r5.acquired, true);
    assert.equal(r5.alreadyHeld, true);
    assert.equal(r5.lock.pid, 555);
    releaseDirLock(rt, r4.lock);
    assert.equal(existsSync(lockPath), false);

    // r250 安全修复:原子落锁(临时文件写满后 linkSync 发布)不残留临时文件
    const rCleanup = acquireDirLock({ runtimeDir: rt, pid: 556, port: 8791, startedAt: iso, isAlive: () => true });
    assert.equal(rCleanup.acquired, true);
    assert.deepEqual(readdirSync(rt).filter((f) => f.endsWith('.tmp')), [], '残留临时文件不得留在 runtimeDir');
    assert.equal(statSync(lockPath).mode & 0o777, 0o600, '新写出的锁权限 0600');
    assert.equal(rCleanup.release(), true);
    assert.equal(existsSync(lockPath), false);

    // 新近损坏锁(年龄 < 2000ms,注入 now 固定在该文件的 mtime 附近):等待重读、总等待约 2000ms 后仍不足
    // 且未变为有效锁 → 返回锁定,绝不删除(第 2 轮复审建议 5)。
    writeFileSync(lockPath, '{not-json');
    const slept = [];
    const fixedNow = Date.now();
    const rNew = acquireDirLock({
      runtimeDir: rt, pid: 557, port: 8792, startedAt: iso, selfPid: 9999, isAlive: () => false,
      now: () => fixedNow, sleep: (ms) => slept.push(ms),
    });
    assert.equal(rNew.acquired, false, '新近损坏锁不得被删除后接管');
    assert.equal(rNew.locked, true);
    assert.equal(rNew.lock, null);
    assert.ok(slept.length >= 1, '新近损坏锁应先等待重读');
    assert.ok(slept.every((ms) => ms === 50), `等待步长应为 50ms: ${JSON.stringify(slept)}`);
    const totalWaited = slept.reduce((a, b) => a + b, 0);
    assert.ok(totalWaited > 0 && totalWaited <= 2050, `总等待不超过约 2000ms,实际 ${totalWaited}`);
    assert.equal(existsSync(lockPath), true, '年龄不足的损坏锁不得被删除');
    assert.equal(readFileSync(lockPath, 'utf8'), '{not-json', '锁文件内容保持原样');

    // 等待期间若别的后端把锁写成有效锁:按有效锁继续处理(陈旧锁接管)
    const sleptValid = [];
    const rBecomesValid = acquireDirLock({
      runtimeDir: rt, pid: 559, port: 8794, startedAt: iso, selfPid: 9999, isAlive: () => false,
      now: () => fixedNow, sleep: (ms) => {
        sleptValid.push(ms);
        writeFileSync(lockPath, JSON.stringify({ pid: 999, port: 1, startedAt: iso }));
      },
    });
    assert.equal(rBecomesValid.acquired, true, '等待期间锁变为有效且陈旧时应接管');
    assert.equal(rBecomesValid.lock.pid, 559);
    assert.equal(rBecomesValid.release(), true);
    assert.equal(existsSync(lockPath), false);

    // 取锁失败(acquired:false, lock:null)经 runtimeLockedError 映射为 CU_RUNTIME_LOCKED
    const corruptLockErr = runtimeLockedError(null);
    assert.ok(corruptLockErr instanceof CuRuntimeError);
    assert.equal(corruptLockErr.code, 'CU_RUNTIME_LOCKED');
    assert.equal(corruptLockErr.lock, null);
    assert.ok(corruptLockErr.message.includes('占用'));

    // 损坏锁年龄 ≥ 2000ms(注入 now):直接按损坏锁删除,不等待
    writeFileSync(lockPath, '{not-json');
    const sleptOld = [];
    const rOld = acquireDirLock({
      runtimeDir: rt, pid: 558, port: 8793, startedAt: iso, selfPid: 9999, isAlive: () => false,
      now: () => Date.now() + 60000, sleep: (ms) => sleptOld.push(ms),
    });
    assert.equal(rOld.acquired, true);
    assert.equal(sleptOld.length, 0, '年龄足够的损坏锁不等待,直接删除重试');
    assert.equal(rOld.release(), true);
    assert.deepEqual(readdirSync(rt).filter((f) => f.endsWith('.tmp')), []);

    // 被其他存活后端占用:管理器拒绝所有运行时操作
    const lockRt = freshRt();
    mkdirSync(lockRt, { recursive: true, mode: 0o700 });
    const ownerIso = new Date(Date.now() - 60000).toISOString();
    writeFileSync(join(lockRt, 'lock'), JSON.stringify({ pid: 4242, port: 6677, startedAt: ownerIso }));
    const { mgr } = makeManager({
      runtimeDir: lockRt, backendPid: 9,
      isProcessAlive: () => true, getProcessStartTime: () => Date.parse(ownerIso) - 1000,
    });
    assert.deepEqual(mgr.getLockOwner(), { pid: 4242, port: 6677, startedAt: ownerIso });
    await assert.rejects(() => mgr.ensureRuntime('s1'), (e) => {
      assert.ok(e instanceof CuRuntimeError);
      assert.equal(e.code, 'CU_RUNTIME_LOCKED');
      assert.equal(e.lock.pid, 4242);
      assert.ok(e.message.includes('进程 4242'));
      return true;
    });
    const stale = await mgr.cleanupStale();
    assert.equal(stale.skipped, true);
    assert.equal(stale.reason, 'CU_RUNTIME_LOCKED');
    mgr.releaseLock();
    writeFileSync(join(lockRt, 'lock'), JSON.stringify({ pid: 4242, port: 6677, startedAt: ownerIso }));
  });

  await check('R03', '派生参数与环境变量逐项、清单/策略按授权生成、.pid 内容、文件与目录权限、残留套接字先删、stopSession 清理并保留 grants.json', async () => {
    const grants = {
      version: 2,
      screenScope: { granted: true, grantedAt: '2026-01-01T00:00:00.000Z' },
      clipboard: { granted: true, grantedAt: '2026-01-01T00:00:00.000Z' },
      browserProfile: { granted: true, grantedAt: '2026-01-01T00:00:00.000Z' },
      foreground: { granted: false, grantedAt: null, expiresAt: null },
      apps: { 'com.apple.TextEdit': { name: '文本编辑', grantedAt: '2026-01-01T00:00:00.000Z' } },
    };
    const { mgr, rt } = makeManager({
      getGrantsForSession: () => ({ grants, sessionApps: ['com.apple.Notes'], sessionClipboard: false, sessionBrowserProfile: false }),
    });
    const sid = 'sess-aaa';
    const short = shortSessionId(sid);
    const paths = runtimeFilePaths(rt, short, 'darwin');
    mkdirSync(join(rt, 's'), { recursive: true, mode: 0o700 });
    writeFileSync(paths.socket, 'stale socket residue');
    writeFileSync(join(rt, 'grants.json'), '{"version":2}\n');

    const desc = await mgr.ensureRuntime(sid);
    assert.equal(desc.socket, paths.socket);
    assert.ok(desc.pid > 0 && alive(desc.pid), '守护进程应存活');
    const starts = startsFor(desc.socket);
    assert.equal(starts.length, 1);
    const st = starts[0];
    assert.equal(st.socketExisted, false, '残留套接字须在派生之前删除');
    assert.deepEqual(st.argv, [
      'serve', '--embedded', '--socket', paths.socket, '--no-permissions-gate', '--permission-mode', 'standard',
      '--capability-manifest', paths.manifestPath, '--approve-capability-manifest', '--grant', 'existing-profile',
    ]);
    assert.equal(st.env.CUA_TELEMETRY_ENABLED, '0');
    assert.equal(st.env.CUA_DRIVER_RS_TELEMETRY_ENABLED, '0');
    assert.equal(st.env.CUA_DRIVER_RS_UPDATE_CHECK, '0');
    assert.equal(st.env.CUA_DRIVER_EMBEDDED, '1');
    assert.equal(st.env.CUA_DRIVER_HOST_BUNDLE_ID, 'com.test.host');
    assert.equal(st.env.CUA_DRIVER_DISABLE_RUN_SCRIPT, '1');
    assert.equal(st.env.CUA_DRIVER_POLICY_FILE, paths.policyPath);

    const manifest = readFileSync(paths.manifestPath, 'utf8');
    assert.match(manifest, /^version: 3$/m);
    assert.ok(manifest.includes('com.apple.TextEdit'));
    assert.ok(manifest.includes('com.apple.Notes'));
    assert.match(manifest, /display: true/);
    assert.match(manifest, /content_kind:/);
    assert.ok(manifest.includes('- text'));
    assert.ok(manifest.includes('existing_profile'));
    const policy = readFileSync(paths.policyPath, 'utf8');
    assert.match(policy, /^deny:/m);
    assert.ok(policy.includes('bring_to_front'));
    assert.ok(policy.includes('delivery_mode'));

    const record = JSON.parse(readFileSync(paths.pidPath, 'utf8'));
    assert.deepEqual(record, {
      pid: desc.pid, exe: driverPath, startedAt: desc.startedAt, sessionId: sid,
      backendPid: process.pid, backendStartedAt: mgr.backendStartedAt,
    });
    assert.ok(!Number.isNaN(Date.parse(record.startedAt)));
    if (process.platform !== 'win32') {
      assert.equal(statSync(rt).mode & 0o777, 0o700);
      assert.equal(statSync(join(rt, 's')).mode & 0o777, 0o700);
      assert.equal(statSync(paths.pidPath).mode & 0o777, 0o600);
      assert.equal(statSync(paths.manifestPath).mode & 0o777, 0o600);
      assert.equal(statSync(paths.policyPath).mode & 0o777, 0o600);
    }
    assert.deepEqual(mgr.getRuntimes(), [{ sessionId: sid, pid: desc.pid, socket: paths.socket, startedAt: desc.startedAt, restarts: 0 }]);
    assert.deepEqual(mgr.listForStatus(), [{
      sessionId: sid, pid: desc.pid, socket: paths.socket, manifestPath: paths.manifestPath,
      policyPath: paths.policyPath, startedAt: desc.startedAt, restarts: 0, lastRestartReason: null,
    }]);

    const stopped = await mgr.stopSession(sid);
    assert.equal(stopped.stopped, true);
    assert.equal(await waitDead(desc.pid), true);
    assert.equal(existsSync(paths.socket), false);
    assert.equal(existsSync(paths.pidPath), false);
    assert.equal(existsSync(paths.manifestPath), false);
    assert.equal(existsSync(paths.policyPath), false);
    assert.equal(existsSync(join(rt, 'grants.json')), true, 'grants.json 必须保留');
    assert.ok(readEvents({ event: 'sigterm', socket: paths.socket }).length >= 1);
    assert.equal(mgr.getRuntimes().length, 0);
  });

  await check('R04', '前台开启策略无约束、无浏览器授权不加 --grant;只本会话剪贴板/浏览器也进入清单与参数', async () => {
    const future = new Date(Date.now() + 3600000).toISOString();
    const grants = {
      version: 2,
      screenScope: { granted: false, grantedAt: null },
      clipboard: { granted: false, grantedAt: null },
      browserProfile: { granted: false, grantedAt: null },
      foreground: { granted: true, grantedAt: new Date().toISOString(), expiresAt: future },
      apps: {},
    };
    const { mgr } = makeManager({ getGrantsForSession: () => grants });
    const desc = await mgr.ensureRuntime('sess-fg');
    const st = startsFor(desc.socket)[0];
    assert.equal(st.argv.includes('--grant'), false);
    assert.equal(st.env.CUA_DRIVER_POLICY_FILE, desc.policyPath);
    const manifest = readFileSync(desc.manifestPath, 'utf8');
    assert.match(manifest, /display: false/);
    assert.ok(!manifest.includes('existing_profile'));
    assert.ok(manifest.includes('apps: []'));
    const policy = readFileSync(desc.policyPath, 'utf8');
    assert.ok(!policy.includes('deny:'));
    assert.ok(!policy.includes('rules:'));
    assert.ok(policy.includes('bring_to_front'));
    await mgr.stopSession('sess-fg');

    const { mgr: mgr2 } = makeManager({
      getGrantsForSession: () => ({
        grants: null, sessionApps: [], sessionClipboard: true, sessionBrowserProfile: true,
      }),
    });
    const d2 = await mgr2.ensureRuntime('sess-session-only');
    const st2 = startsFor(d2.socket)[0];
    assert.ok(st2.argv.includes('--grant'));
    assert.equal(st2.argv[st2.argv.indexOf('--grant') + 1], 'existing-profile');
    const m2 = readFileSync(d2.manifestPath, 'utf8');
    assert.ok(m2.includes('content_kind:'));
    assert.ok(m2.includes('existing_profile'));
    const p2 = readFileSync(d2.policyPath, 'utf8');
    assert.match(p2, /^deny:/m);
    await mgr2.stopSession('sess-session-only');
  });

  await check('R05', '就绪超时与启动失败:判 CU_RUNTIME_START_FAILED 并清理子进程、套接字与配套文件', async () => {
    const { mgr, rt } = makeManager({ getGrantsForSession: () => ({ grants: null }), readyTimeoutMs: 250, readyPollMs: 10 });
    const before = readEvents({ event: 'start' }).length;
    writeFileSync(ctlFile, JSON.stringify({ noListen: true }));
    try {
      await assert.rejects(() => mgr.ensureRuntime('sess-timeout'), (e) => {
        assert.ok(e instanceof CuRuntimeError);
        assert.equal(e.code, 'CU_RUNTIME_START_FAILED');
        assert.ok(e.message.startsWith('电脑操控运行时启动失败：'));
        assert.ok(e.message.includes('等待运行时套接字就绪超时'), e.message);
        return true;
      });
    } finally {
      writeFileSync(ctlFile, '{}');
    }
    const started = readEvents({ event: 'start' }).slice(before);
    assert.equal(started.length, 1);
    assert.equal(await waitDead(started[0].pid), true, '失败后子进程必须清理');
    const sDir = join(rt, 's');
    assert.equal(existsSync(sDir) ? readdirSync(sDir).filter((f) => f.endsWith('.pid') || f.endsWith('.sock') || f.endsWith('.yaml')).length : 0, 0);
    assert.equal(mgr.getRuntimes().length, 0);
    for (const p of [started[0].socket, started[0].socket.replace(/\.sock$/, '.pid'),
      started[0].socket.replace(/\.sock$/, '.manifest.yaml'), started[0].socket.replace(/\.sock$/, '.policy.yaml')]) {
      assert.equal(existsSync(p), false, `半成品未清理: ${p}`);
    }

    const badDriver = { path: join(base, 'no-such-driver'), source: 'override', invalidReason: null };
    const { mgr: mgr2 } = makeManager({ driver: badDriver, getGrantsForSession: () => ({ grants: null }), readyTimeoutMs: 300 });
    await assert.rejects(() => mgr2.ensureRuntime('sess-spawn-fail'), (e) => {
      assert.equal(e.code, 'CU_RUNTIME_START_FAILED');
      assert.ok(e.message.includes('电脑操控运行时启动失败：'), e.message);
      return true;
    });
    assert.equal(mgr2.getRuntimes().length, 0);
  });

  await check('R06', '去抖合并:100ms 窗口内两次触发只重启一次,restarts +1,lastRestartReason 取最后到达原因,重连一次', async () => {
    const { mgr, logs } = makeManager({ getGrantsForSession: () => ({ grants: null }) });
    const sid = 'sess-deb';
    const first = await mgr.ensureRuntime(sid);
    const reconnects = [];
    const handle = mgr.registerClient(sid, { reconnect: (name) => { reconnects.push(name); } });
    const p1 = mgr.triggerRestart(sid, { reason: 'grant' });
    await sleep(30);
    const p2 = mgr.triggerRestart(sid, { reason: 'foreground-on' });
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.restarted, true);
    assert.equal(r2.restarted, true);
    const st = mgr.listForStatus()[0];
    assert.equal(st.restarts, 1);
    assert.equal(st.lastRestartReason, 'foreground-on');
    assert.notEqual(st.pid, first.pid);
    assert.ok(alive(st.pid));
    assert.equal(await waitDead(first.pid), true);
    assert.deepEqual(reconnects, ['ccgui-computer-use']);
    assert.equal(startsFor(first.socket).length, 2, '初始 1 次 + 重启 1 次');
    assert.ok(logs.includes(`[cu-runtime] restart session=${shortSessionId(sid)} reason=foreground-on`));
    assert.equal(logs.filter((l) => l.includes('[cu-runtime] restart ')).length, 1);
    await handle.unregister();
    assert.equal(mgr.getRuntimes().length, 0);
  });

  await check('R07', '重启进行中到达的触发转待办:本次结束后用最新授权再执行一次,restarts +1、reason 取待办', async () => {
    let extraApp = false;
    const { mgr, logs } = makeManager({
      getGrantsForSession: () => ({
        grants: {
          version: 2, screenScope: { granted: false, grantedAt: null }, clipboard: { granted: false, grantedAt: null },
          browserProfile: { granted: false, grantedAt: null }, foreground: { granted: false, grantedAt: null, expiresAt: null },
          apps: extraApp ? { 'com.apple.Notes': { name: 'Notes', grantedAt: 't' } } : {},
        },
      }),
    });
    const sid = 'sess-inflight';
    const first = await mgr.ensureRuntime(sid);
    let reconnectCalls = 0;
    let releaseFirst = null;
    const gate = new Promise((r) => { releaseFirst = r; });
    const handle = mgr.registerClient(sid, {
      async reconnect() {
        reconnectCalls += 1;
        if (reconnectCalls === 1) await gate;
      },
    });
    const handleBad = mgr.registerClient(sid, { async reconnect() { throw new Error('reconnect-boom'); } });
    const p1 = mgr.triggerRestart(sid, { reason: 'grant' });
    assert.equal(await waitFor(() => reconnectCalls === 1, 3000), true, '第一次重启应已到重连阶段');
    extraApp = true;
    const p2 = mgr.triggerRestart(sid, { reason: 'session-grant' });
    await sleep(40);
    assert.equal(mgr.listForStatus()[0].restarts, 1, '进行中不应并发第二次重启');
    releaseFirst();
    await Promise.all([p1, p2]);
    const st = mgr.listForStatus()[0];
    assert.equal(st.restarts, 2);
    assert.equal(st.lastRestartReason, 'session-grant');
    assert.equal(reconnectCalls, 2);
    assert.ok(readFileSync(st.manifestPath, 'utf8').includes('com.apple.Notes'), '第二次应使用最新授权');
    assert.equal(startsFor(first.socket).length, 3);
    assert.ok(logs.some((l) => l.includes('[cu-runtime] reconnect failed') && l.includes('reconnect-boom')), '重连失败应记录日志');
    assert.ok(alive(st.pid), '重连失败不回滚已重启的守护');
    const restartLines = logs.filter((l) => l.includes('[cu-runtime] restart '));
    assert.deepEqual(restartLines, [
      `[cu-runtime] restart session=${shortSessionId(sid)} reason=grant`,
      `[cu-runtime] restart session=${shortSessionId(sid)} reason=session-grant`,
    ]);
    await handle.unregister();
    await handleBad.unregister();
  });

  await check('R08', '全局重启逐个会话执行(不并发)、期间新触发并入待办再执行一次、返回重启会话数', async () => {
    let active = 0;
    let maxActive = 0;
    let triggered = false;
    let pDeferred = null;
    const { mgr } = makeManager({ getGrantsForSession: () => ({ grants: null }) });
    const a = await mgr.ensureRuntime('sess-global-a');
    const b = await mgr.ensureRuntime('sess-global-b');
    const reconnectA = async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await sleep(40);
      active -= 1;
      if (!triggered) {
        triggered = true;
        pDeferred = mgr.triggerRestart('sess-global-b', { reason: 'session-grant' });
      }
    };
    const reconnectB = async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await sleep(25);
      active -= 1;
    };
    const hA = mgr.registerClient('sess-global-a', { reconnect: reconnectA });
    const hB = mgr.registerClient('sess-global-b', { reconnect: reconnectB });
    const res = await mgr.restartAll({ reason: 'grant' });
    assert.equal(res.ok, true);
    assert.equal(res.restarted, 2);
    assert.ok(pDeferred, '全局重启期间的重连应能触发待办');
    await pDeferred;
    assert.equal(maxActive, 1, `SIGTERM/重连不得并发, maxActive=${maxActive}`);
    const sa = mgr.listForStatus().find((s) => s.sessionId === 'sess-global-a');
    const sb = mgr.listForStatus().find((s) => s.sessionId === 'sess-global-b');
    assert.equal(sa.restarts, 1);
    assert.equal(sa.lastRestartReason, 'grant');
    assert.equal(sb.restarts, 2, '全局一次 + 待办一次');
    assert.equal(sb.lastRestartReason, 'session-grant');
    assert.ok(alive(sa.pid) && alive(sb.pid));
    assert.equal(startsFor(a.socket).length, 2);
    assert.equal(startsFor(b.socket).length, 3);
    await hA.unregister();
    await hB.unregister();
    assert.equal(mgr.getRuntimes().length, 0);
  });

  await check('R09', 'recheck 仅辅助功能/屏幕录制有变化才重启;无变化不重启;force:true 总是重启;比较函数可注入', async () => {
    const { mgr } = makeManager({ getGrantsForSession: () => ({ grants: null }) });
    const sid = 'sess-recheck';
    await mgr.ensureRuntime(sid);
    assert.equal(mgr.notePermissionCheck({ accessibility: true, screenRecording: true }), false, '首次只建立基线');
    assert.equal(mgr.notePermissionCheck({ accessibility: true, screenRecording: true }), false);
    let res = await mgr.restartAll({ reason: 'recheck' });
    assert.deepEqual(res, { ok: true, restarted: 0, skipped: true });
    assert.equal(mgr.listForStatus()[0].restarts, 0);
    assert.equal(mgr.notePermissionCheck({ accessibility: true, screenRecording: false }), true);
    res = await mgr.restartAll({ reason: 'recheck' });
    assert.equal(res.ok, true);
    assert.equal(res.restarted, 1);
    assert.equal(mgr.listForStatus()[0].restarts, 1);
    assert.equal(mgr.listForStatus()[0].lastRestartReason, 'recheck');
    assert.equal(mgr.notePermissionCheck({ accessibility: true, screenRecording: false }), false);
    res = await mgr.restartAll({ reason: 'recheck' });
    assert.deepEqual(res, { ok: true, restarted: 0, skipped: true });
    assert.equal(mgr.listForStatus()[0].restarts, 1);
    res = await mgr.restartAll({ reason: 'recheck', force: true });
    assert.equal(res.restarted, 1);
    assert.equal(mgr.listForStatus()[0].restarts, 2);
    assert.equal(mgr.listForStatus()[0].lastRestartReason, 'recheck');
    const same = { accessibility: true, screenRecording: true };
    assert.equal((await mgr.restartAll({ reason: 'recheck', previous: same, next: { ...same } })).skipped, true);
    const r3 = await mgr.restartAll({ reason: 'recheck', previous: same, next: { accessibility: false, screenRecording: true } });
    assert.equal(r3.restarted, 1);
    assert.equal(mgr.listForStatus()[0].restarts, 3);
    await mgr.stopSession(sid);

    const { mgr: mgr2 } = makeManager({
      getGrantsForSession: () => ({ grants: null }),
      comparePermissions: (a, b) => a.accessibility !== b.accessibility,
    });
    assert.equal(mgr2.notePermissionCheck({ accessibility: true, screenRecording: true }), false);
    assert.equal(mgr2.notePermissionCheck({ accessibility: true, screenRecording: true }), false);
    assert.equal((await mgr2.restartAll({ reason: 'recheck' })).skipped, true);
    assert.equal(mgr2.notePermissionCheck({ accessibility: true, screenRecording: false }), false, '自定义比较函数只看辅助功能');
    assert.equal((await mgr2.restartAll({ reason: 'recheck' })).skipped, true);
    assert.equal(mgr2.notePermissionCheck({ accessibility: false, screenRecording: false }), true);
    const r2 = await mgr2.restartAll({ reason: 'recheck' });
    assert.equal(r2.skipped, undefined);
    assert.equal(r2.restarted, 0);
  });

  await check('R10', 'cleanupStale:只杀父后端已死且 exe 一致的残留进程;父后端存活或不匹配不杀;损坏记录删文件;父 pid 复用按死处理', async () => {
    const hKill = spawnHelper();
    const hKeep = spawnHelper();
    const hParent = spawnHelper();
    const hReuse = spawnHelper();
    const rt = freshRt();
    const iso = new Date(Date.now() - 60000).toISOString();
    const reuseIso = new Date(Date.now() - 1000).toISOString();
    const matchExe = '/fake/vendor/cua-driver';
    const writeRec = (baseName, record) => {
      const paths = runtimeFilePaths(rt, baseName, 'darwin');
      mkdirSync(join(rt, 's'), { recursive: true, mode: 0o700 });
      writeFileSync(paths.pidPath, record === null ? '{corrupt json' : JSON.stringify(record));
      writeFileSync(paths.socket, 'x');
      writeFileSync(paths.manifestPath, 'm');
      writeFileSync(paths.policyPath, 'p');
      return paths;
    };
    const p1 = writeRec('r1', { pid: hKill.pid, exe: matchExe, startedAt: iso, sessionId: 's1', backendPid: 999001, backendStartedAt: iso });
    const p2 = writeRec('r2', { pid: hKeep.pid, exe: matchExe, startedAt: iso, sessionId: 's2', backendPid: 999002, backendStartedAt: iso });
    const p3 = writeRec('r3', { pid: hKeep.pid, exe: matchExe, startedAt: iso, sessionId: 's3', backendPid: hParent.pid, backendStartedAt: iso });
    const p4 = writeRec('r4', null);
    const p5 = writeRec('r5', { pid: 999003, exe: matchExe, startedAt: reuseIso, sessionId: 's5', backendPid: hReuse.pid, backendStartedAt: reuseIso });
    const { mgr } = makeManager({
      runtimeDir: rt,
      isProcessAlive: (pid) => (Number(pid) >= 999000 ? false : alive(pid)),
      getProcessStartTime: (pid) => (pid === hReuse.pid ? Date.parse(reuseIso) + 10000 : Date.parse(iso) - 5000),
      getProcessExe: (pid) => (pid === hKill.pid ? matchExe : '/fake/other/cua-driver'),
      killTimeoutMs: 300, exitPollMs: 10,
    });
    const res = await mgr.cleanupStale();
    assert.deepEqual(res, { skipped: false, checked: 5, killed: 1, removed: 4, skippedAlive: 1 });
    assert.equal(await waitDead(hKill.pid), true, '匹配的残留进程应被结束');
    assert.equal(alive(hKeep.pid), true, 'exe 不一致不能杀');
    assert.equal(alive(hParent.pid), true);
    assert.equal(alive(hReuse.pid), true);
    for (const p of [p1, p2, p4, p5]) {
      assert.equal(existsSync(p.pidPath), false, `应删除 ${p.pidPath}`);
      assert.equal(existsSync(p.socket), false);
      assert.equal(existsSync(p.manifestPath), false);
      assert.equal(existsSync(p.policyPath), false);
    }
    for (const f of [p3.pidPath, p3.socket, p3.manifestPath, p3.policyPath]) assert.equal(existsSync(f), true, `父后端存活应保留 ${f}`);
  });

  await check('R11', '会话最后一个命令行进程退出自动结束守护并删文件;stopAll 结束全部运行时并保留 grants.json', async () => {
    const { mgr, rt } = makeManager({ getGrantsForSession: () => ({ grants: null }) });
    const sid = 'sess-end';
    const desc = await mgr.ensureRuntime(sid);
    writeFileSync(join(rt, 'grants.json'), '{"version":2}\n');
    const h1 = mgr.registerClient(sid, { reconnect: async () => {} });
    const h2 = mgr.registerClient(sid, {});
    assert.equal(mgr.clientCount(sid), 2);
    await h1.unregister();
    assert.equal(mgr.clientCount(sid), 1);
    assert.ok(mgr.getRuntime(sid), '还有命令行进程时不能停');
    assert.equal(alive(desc.pid), true);
    await h2.unregister();
    await waitFor(() => !mgr.getRuntime(sid) && !alive(desc.pid) && !existsSync(desc.socket));
    assert.equal(alive(desc.pid), false);
    for (const f of [desc.socket, desc.pidPath, desc.manifestPath, desc.policyPath]) assert.equal(existsSync(f), false);
    assert.equal(existsSync(join(rt, 'grants.json')), true);
    assert.equal(mgr.clientCount(sid), 0);

    const a = await mgr.ensureRuntime('sess-stop-a');
    const b = await mgr.ensureRuntime('sess-stop-b');
    const res = await mgr.stopAll();
    assert.deepEqual(res, { ok: true, stopped: 2 });
    assert.equal(await waitDead(a.pid), true);
    assert.equal(await waitDead(b.pid), true);
    for (const d of [a, b]) {
      for (const f of [d.socket, d.pidPath, d.manifestPath, d.policyPath]) assert.equal(existsSync(f), false);
    }
    assert.equal(existsSync(join(rt, 'grants.json')), true);
    assert.equal(mgr.getRuntimes().length, 0);
    assert.equal(existsSync(join(rt, 'lock')), true, '卸载不清单实例锁');
    mgr.releaseLock();
    assert.equal(existsSync(join(rt, 'lock')), false);
  });

  await check('R12', '忽略 SIGTERM 的进程:等待 killTimeoutMs 后 SIGKILL,并清理残留文件', async () => {
    const { mgr } = makeManager({
      getGrantsForSession: () => ({ grants: null }), killTimeoutMs: 250, exitPollMs: 15,
    });
    writeFileSync(ctlFile, JSON.stringify({ ignoreSigterm: true }));
    let desc;
    let elapsed = 0;
    try {
      desc = await mgr.ensureRuntime('sess-kill');
      const t0 = Date.now();
      await mgr.stopSession('sess-kill');
      elapsed = Date.now() - t0;
    } finally {
      writeFileSync(ctlFile, '{}');
    }
    assert.ok(elapsed >= 200, `应先等 SIGTERM 超时再 SIGKILL, elapsed=${elapsed}`);
    assert.equal(await waitDead(desc.pid), true);
    for (const f of [desc.socket, desc.pidPath, desc.manifestPath, desc.policyPath]) assert.equal(existsSync(f), false);
    const terms = readEvents({ event: 'sigterm', socket: desc.socket });
    assert.ok(terms.length >= 1);
    assert.equal(terms[0].ignored, true);
    assert.equal(mgr.getRuntimes().length, 0);
  });

  await check('R13', '套接字路径超过 103 字节:给出可诊断的 CU_RUNTIME_START_FAILED,不派生进程,不留半成品', async () => {
    const longRt = join(base, 'L'.repeat(70), 'rt');
    const { mgr } = makeManager({ runtimeDir: longRt, getGrantsForSession: () => ({ grants: null }) });
    const before = readEvents({ event: 'start' }).length;
    await assert.rejects(() => mgr.ensureRuntime('sess-long'), (e) => {
      assert.ok(e instanceof CuRuntimeError);
      assert.equal(e.code, 'CU_RUNTIME_START_FAILED');
      assert.ok(e.message.startsWith('电脑操控运行时启动失败：'));
      assert.ok(e.message.includes('套接字路径过长'), e.message);
      assert.ok(e.message.includes('103'), e.message);
      assert.ok(e.reason.includes('套接字路径过长'));
      return true;
    });
    assert.equal(readEvents({ event: 'start' }).length, before);
    assert.equal(mgr.getRuntimes().length, 0);
    mgr.releaseLock();
  });

  await check('R14', 'rekeySession:草稿临时键改到正式键(sessionId/shortId/pid 文件更新、socket 路径不变、客户端保留、triggerRestart/listForStatus/注销按新键、冲突与 no-op)', async () => {
    const { mgr } = makeManager({ getGrantsForSession: () => ({ grants: null }) });
    const oldKey = 'draft:draft-r14';
    const newKey = 'dddddddd-0000-4000-8000-0000000000d1';
    const desc = await mgr.ensureRuntime(oldKey);
    const oldShort = shortSessionId(oldKey);
    assert.equal(desc.shortId, oldShort);
    const pidRec = JSON.parse(readFileSync(desc.pidPath, 'utf8'));
    assert.equal(pidRec.sessionId, oldKey);
    const reconnects = [];
    const handle = mgr.registerClient(oldKey, { label: 'proc-r14', reconnect: (name) => { reconnects.push(name); } });
    const res = mgr.rekeySession(oldKey, newKey);
    assert.deepEqual(res, { rekeyed: true, oldKey, newKey, sessionId: newKey });
    assert.equal(mgr.getRuntime(oldKey), null, '旧键不再可查');
    const cur = mgr.getRuntime(newKey);
    assert.ok(cur, '新键可查');
    assert.equal(cur.sessionId, newKey);
    assert.equal(cur.shortId, shortSessionId(newKey));
    assert.equal(cur.socket, desc.socket, '已有套接字路径不变');
    assert.equal(cur.pidPath, desc.pidPath, '文件名不变');
    assert.equal(cur.pid, desc.pid);
    assert.equal(cur.restarts, 0);
    assert.equal(mgr.getSocket(newKey), desc.socket);
    assert.equal(mgr.getSocket(oldKey), null);
    assert.equal(existsSync(desc.socket), true);
    const pidAfter = JSON.parse(readFileSync(desc.pidPath, 'utf8'));
    assert.deepEqual(pidAfter, { ...pidRec, sessionId: newKey }, 'pid 文件只改 sessionId');
    assert.equal(statSync(desc.pidPath).mode & 0o777, 0o600);
    assert.equal(mgr.clientCount(newKey), 1, '已登记客户端保留');
    assert.equal(mgr.clientCount(oldKey), 0);
    assert.equal(mgr.getRuntimes()[0].sessionId, newKey);
    assert.equal(mgr.listForStatus()[0].sessionId, newKey);
    assert.equal(mgr.listForStatus()[0].socket, desc.socket);
    // no-op 与目标已存在不覆盖
    assert.deepEqual(mgr.rekeySession('no-such-old', 'x'), { rekeyed: false, reason: 'not_found' });
    assert.deepEqual(mgr.rekeySession(newKey, newKey), { rekeyed: false, reason: 'same' });
    assert.deepEqual(mgr.rekeySession('', newKey), { rekeyed: false, reason: 'invalid' });
    await mgr.ensureRuntime('sess-r14-other');
    assert.deepEqual(mgr.rekeySession(newKey, 'sess-r14-other'), { rekeyed: false, reason: 'target_exists' });
    assert.ok(mgr.getRuntime(newKey), '冲突时源运行时保持');
    assert.equal(mgr.getRuntime('sess-r14-other').sessionId, 'sess-r14-other', '目标不被覆盖');
    // triggerRestart(newKey) 生效并重连,套接字沿用旧路径
    const rr = await mgr.triggerRestart(newKey, { reason: 'grant' });
    assert.equal(rr.restarted, true);
    const st = mgr.listForStatus().find((x) => x.sessionId === newKey);
    assert.equal(st.restarts, 1);
    assert.equal(st.lastRestartReason, 'grant');
    assert.equal(st.socket, desc.socket);
    assert.notEqual(st.pid, desc.pid, '重启派生新进程');
    assert.equal(await waitDead(desc.pid), true, '旧守护退出');
    assert.deepEqual(reconnects, ['ccgui-computer-use']);
    const pidRestarted = JSON.parse(readFileSync(desc.pidPath, 'utf8'));
    assert.equal(pidRestarted.sessionId, newKey, '重启后 pid 文件写新正式编号');
    assert.equal(pidRestarted.pid, st.pid);
    // 最后一个客户端注销按新键停止运行时并删文件
    await handle.unregister();
    assert.equal(mgr.getRuntime(newKey), null);
    for (const f of [desc.socket, desc.pidPath, desc.manifestPath, desc.policyPath]) assert.equal(existsSync(f), false);
    assert.equal(mgr.getRuntime('sess-r14-other').sessionId, 'sess-r14-other');
    await mgr.stopSession('sess-r14-other');
    mgr.releaseLock();
  });

  await check('R15', 'allApps 扫描超时日志降级、停机竞态中断与 restartAll 多会话单次预扫复用', async () => {
    const allAppsGrants = () => ({
      grants: {
        version: 2,
        allApps: { granted: true, grantedAt: '2026-06-01T00:00:00.000Z' },
        apps: {},
      },
    });
    // 1) 扫描超时:记警告日志并降级为空列表正常启动
    const timeoutLogs = [];
    const { mgr: mgrTimeout } = makeManager({
      getGrantsForSession: allAppsGrants,
      scanAppsTimeoutMs: 40,
      logger: (line) => timeoutLogs.push(line),
      listInstalledApps: () => new Promise(() => {}),
    });
    const d1 = await mgrTimeout.ensureRuntime('sess-r15-timeout');
    assert.ok(d1.pid, '扫描超时应降级为 [] 继续启动');
    assert.ok(timeoutLogs.some((l) => l.includes('listInstalledApps failed')), `超时应记警告日志: ${timeoutLogs.join('; ')}`);
    await mgrTimeout.stopSession('sess-r15-timeout');
    mgrTimeout.releaseLock();

    // 2) 扫描挂起期间触发 stopSession:返回后立即中止,不写盘不派生子进程
    let releaseScan;
    const scanStarted = new Promise((res) => { releaseScan = res; });
    let scanResolve;
    const { mgr: mgrRace } = makeManager({
      getGrantsForSession: allAppsGrants,
      listInstalledApps: () => new Promise((resolve) => {
        releaseScan();
        scanResolve = resolve;
      }),
    });
    const beforeStarts = readEvents({ event: 'start' }).length;
    const ensurePromise = mgrRace.ensureRuntime('sess-r15-race').catch((e) => e);
    await scanStarted;
    const stopPromise = mgrRace.stopSession('sess-r15-race');
    scanResolve([{ id: 'com.apple.TextEdit', name: 'TextEdit' }]);
    const ensureOutcome = await ensurePromise;
    await stopPromise;
    assert.ok(ensureOutcome instanceof Error, '停机竞态应中止启动');
    assert.equal(readEvents({ event: 'start' }).length, beforeStarts, '停机竞态不得派生守护进程');
    assert.equal(mgrRace.getRuntime('sess-r15-race'), null);
    mgrRace.releaseLock();

    // 3) restartAll 多会话批内单次预扫复用
    let scanCalls = 0;
    let currentAllApps = false;
    const { mgr: mgrBatch } = makeManager({
      getGrantsForSession: () => ({
        grants: {
          version: 2,
          allApps: { granted: currentAllApps, grantedAt: currentAllApps ? '2026-06-01T00:00:00.000Z' : null },
          apps: {},
        },
      }),
      listInstalledApps: async () => {
        scanCalls += 1;
        return [
          { id: 'com.apple.TextEdit', name: 'TextEdit' },
          { id: 'com.apple.Terminal', name: 'Terminal' },
        ];
      },
    });
    const sa = await mgrBatch.ensureRuntime('sess-r15-a');
    const sb = await mgrBatch.ensureRuntime('sess-r15-b');
    assert.equal(scanCalls, 0);
    currentAllApps = true;
    const res = await mgrBatch.restartAll({ reason: 'grant' });
    assert.equal(res.restarted, 2);
    assert.equal(scanCalls, 1, `restartAll 两个会话应共享同一次预扫, 实际 ${scanCalls} 次`);
    const ma = readFileSync(sa.manifestPath, 'utf8');
    const mb = readFileSync(sb.manifestPath, 'utf8');
    assert.ok(ma.includes('bundle_id: com.apple.TextEdit') && !ma.includes('com.apple.Terminal'));
    assert.ok(mb.includes('bundle_id: com.apple.TextEdit') && !mb.includes('com.apple.Terminal'));
    await mgrBatch.stopAll();
    mgrBatch.releaseLock();
  });
}

try {
  await main();
} finally {
  for (const mgr of managers) {
    try { await mgr.stopAll(); } catch { /* ignore */ }
    try { mgr.releaseLock(); } catch { /* ignore */ }
  }
  for (const child of helpers) {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
  }
  try { rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
