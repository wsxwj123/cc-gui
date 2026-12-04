// check-r223-registry:server/services/cli-session-registry.js(r223 T14;接口 3.0「命令行登记」、3.11)。
// node tests/unit/check-r223-registry.mjs
// 在 realpath(tmpdir) 下自建的临时目录里造假登记;进程存活与启动时刻用本文件的替身注入,另有一组用默认实现对本机真进程核对。
// 不碰真实 ~/.claude;结束时只删本次 mkdtemp 建的目录。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'r223-registry-'));
process.env.HOME = root; process.env.USERPROFILE = root;
const reg = await import('../../server/services/cli-session-registry.js');

const results = [];
let n = 0;
async function check(name, fn) {
  const cfg = path.join(root, `cfg${++n}`);
  try { await fn(cfg); results.push(true); console.log(`  ok  ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 4).join('\n       ')}`); }
}
const rid = () => crypto.randomUUID();
const sessDir = (cfg) => path.join(cfg, 'sessions');
function writeReg(cfg, name, body) {
  fs.mkdirSync(sessDir(cfg), { recursive: true });
  const file = path.join(sessDir(cfg), name);
  fs.writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body));
  return file;
}
// 替身:alive = 活着的进程号集合;starts = 进程号 → 启动时刻(null = 取不到,'throw' = 抛错)。记下每次调用。
function fakeDeps(cfg, { alive = [], starts = {} } = {}) {
  const calls = { isAlive: [], startTimeOf: [] };
  const live = new Set(alive);
  return {
    calls,
    deps: {
      configDir: cfg,
      isAlive: (pid) => { calls.isAlive.push(pid); return live.has(pid); },
      startTimeOf: async (pid) => {
        calls.startTimeOf.push(pid);
        const v = starts[pid];
        if (v === 'throw') throw new Error('no ps');
        return v === undefined ? null : v;
      },
    },
  };
}
const T = 1_796_000_000_000;
const VERDICTS = new Set(['none', 'live', 'unverified']);

console.log('[五种情形]');
await check('有效:会话相符、进程活着、启动时刻不晚于 startedAt+2000(正好 +2000 也算)→ live', async (cfg) => {
  const S = rid();
  writeReg(cfg, '101.json', { pid: 101, sessionId: S, startedAt: T, cwd: '/x', version: '2.1.334' });
  let f = fakeDeps(cfg, { alive: [101], starts: { 101: T - 500 } });
  assert.equal(await reg.liveRegistration(S, f.deps), 'live');
  f = fakeDeps(cfg, { alive: [101], starts: { 101: T + 2000 } });
  assert.equal(await reg.liveRegistration(S, f.deps), 'live');
  assert.deepEqual(f.calls, { isAlive: [101], startTimeOf: [101] });
});
await check('未验证:取不到启动时刻(null / 抛错)、startedAt 不是数字(字符串 / 缺 / NaN)、判断不了是否活着 → unverified', async (cfg) => {
  const S = rid();
  writeReg(cfg, '201.json', { pid: 201, sessionId: S, startedAt: T });
  assert.equal(await reg.liveRegistration(S, fakeDeps(cfg, { alive: [201], starts: { 201: null } }).deps), 'unverified');
  assert.equal(await reg.liveRegistration(S, fakeDeps(cfg, { alive: [201], starts: { 201: 'throw' } }).deps), 'unverified');
  for (const startedAt of ['yesterday', undefined, null, String(T)]) {
    writeReg(cfg, '201.json', { pid: 201, sessionId: S, startedAt });
    const f = fakeDeps(cfg, { alive: [201], starts: { 201: T } });
    assert.equal(await reg.liveRegistration(S, f.deps), 'unverified', `startedAt=${startedAt}`);
    assert.deepEqual(f.calls.startTimeOf, [], 'startedAt 不是数字时不必取启动时刻');
  }
  writeReg(cfg, '201.json', { pid: 201, sessionId: S, startedAt: T });
  const throwing = { ...fakeDeps(cfg).deps, isAlive: () => { throw new Error('x'); } };
  assert.equal(await reg.liveRegistration(S, throwing), 'unverified');
});
await check('进程已不在 → 忽略(none),不取启动时刻;pid 不是正整数 → 忽略', async (cfg) => {
  const S = rid();
  writeReg(cfg, '301.json', { pid: 301, sessionId: S, startedAt: T });
  const f = fakeDeps(cfg, { alive: [], starts: { 301: T } });
  assert.equal(await reg.liveRegistration(S, f.deps), 'none');
  assert.deepEqual(f.calls, { isAlive: [301], startTimeOf: [] });
  for (const pid of ['301', 0, -5, 1.5, null]) {
    writeReg(cfg, '301.json', { pid, sessionId: S, startedAt: T });
    const g = fakeDeps(cfg, { alive: [301, '301', 0, -5, 1.5, null], starts: { 301: T } });
    assert.equal(await reg.liveRegistration(S, g.deps), 'none', `pid=${pid}`);
    assert.deepEqual(g.calls.isAlive, [301], '只按文件名里的进程号查过一次存活(第二批第 21 条);内容里的 pid 不合格,不再查');
  }
});
await check('编号被复用:进程启动时刻晚于 startedAt+2000 → 忽略(none)', async (cfg) => {
  const S = rid();
  writeReg(cfg, '401.json', { pid: 401, sessionId: S, startedAt: T });
  assert.equal(await reg.liveRegistration(S, fakeDeps(cfg, { alive: [401], starts: { 401: T + 2001 } }).deps), 'none');
  assert.equal(await reg.liveRegistration(S, fakeDeps(cfg, { alive: [401], starts: { 401: T + 3_600_000 } }).deps), 'none');
});
await check('会话不符 → none,不取启动时刻(存活只按文件名里的进程号在读之前查过一次)', async (cfg) => {
  const S = rid();
  writeReg(cfg, '501.json', { pid: 501, sessionId: rid(), startedAt: T });
  writeReg(cfg, '502.json', { pid: 502, sessionId: S.toUpperCase(), startedAt: T });
  const f = fakeDeps(cfg, { alive: [501, 502], starts: { 501: T, 502: T } });
  assert.equal(await reg.liveRegistration(S, f.deps), 'none');
  assert.deepEqual([[...f.calls.isAlive].sort(), f.calls.startTimeOf], [[501, 502], []]);
});

await check('第二批第 18 条:ownPids 里的进程号(本后端自己起的命令行)不算:文件名是它的不打开,内容里的 pid 是它的也忽略', async (cfg) => {
  const S = rid();
  writeReg(cfg, '901.json', { pid: 901, sessionId: S, startedAt: T });
  const f = fakeDeps(cfg, { alive: [901], starts: { 901: T } });
  assert.equal(await reg.liveRegistration(S, { ...f.deps, ownPids: [901] }), 'none');
  assert.deepEqual(f.calls, { isAlive: [], startTimeOf: [] });
  writeReg(cfg, '902.json', { pid: 901, sessionId: S, startedAt: T });
  assert.equal(await reg.liveRegistration(S, { ...fakeDeps(cfg, { alive: [901, 902], starts: { 901: T } }).deps, ownPids: new Set([901]) }), 'none');
  assert.equal(await reg.liveRegistration(S, fakeDeps(cfg, { alive: [901, 902], starts: { 901: T } }).deps), 'live', '不给 ownPids 时照常');
});

console.log('[合并与边界]');
await check('多份登记:有一份有效 → live;没有有效、有未验证 → unverified;其余忽略', async (cfg) => {
  const S = rid();
  writeReg(cfg, '601.json', { pid: 601, sessionId: S, startedAt: 'x' });
  writeReg(cfg, '602.json', { pid: 602, sessionId: S, startedAt: T });
  writeReg(cfg, '603.json', { pid: 603, sessionId: S, startedAt: T });
  assert.equal(await reg.liveRegistration(S, fakeDeps(cfg, { alive: [601, 602], starts: { 602: T } }).deps), 'live');
  assert.equal(await reg.liveRegistration(S, fakeDeps(cfg, { alive: [601, 603], starts: { 603: T + 9999 } }).deps), 'unverified');
  assert.equal(await reg.liveRegistration(S, fakeDeps(cfg, { alive: [603], starts: { 603: T + 9999 } }).deps), 'none');
});
await check('登记目录不存在 / 是个文件 → none;sessionId 不是非空字符串 → none;没给 configDir → 拒绝(TypeError)', async (cfg) => {
  const S = rid();
  assert.equal(await reg.liveRegistration(S, fakeDeps(cfg).deps), 'none');
  fs.mkdirSync(cfg, { recursive: true }); fs.writeFileSync(sessDir(cfg), 'not a dir');
  assert.equal(await reg.liveRegistration(S, fakeDeps(cfg).deps), 'none');
  for (const bad of [undefined, null, '', 7]) assert.equal(await reg.liveRegistration(bad, fakeDeps(cfg).deps), 'none');
  await assert.rejects(reg.liveRegistration(S, { isAlive: () => true }), TypeError);
  await assert.rejects(reg.liveRegistration(S), TypeError);
});
await check('写到一半、不是 JSON 对象、列目录后被删的登记 → 跳过;读登记出错(无权限)→ 拒绝', async (cfg) => {
  const S = rid();
  writeReg(cfg, '701.json', '{"pid":701,"sessionId":"' + S);
  writeReg(cfg, '702.json', 'null'); writeReg(cfg, '703.json', '[]'); writeReg(cfg, '704.json', '"x"');
  const gone = writeReg(cfg, '705.json', { pid: 705, sessionId: S, startedAt: T });
  const keep = fs.promises.open;
  fs.promises.open = function (file, ...rest) { if (String(file) === gone) fs.rmSync(gone, { force: true }); return keep.call(this, file, ...rest); };
  try {
    assert.equal(await reg.liveRegistration(S, fakeDeps(cfg, { alive: [701, 702, 703, 704, 705], starts: { 701: T, 705: T } }).deps), 'none');
  } finally { fs.promises.open = keep; }
  const locked = writeReg(cfg, '706.json', { pid: 706, sessionId: S, startedAt: T });
  fs.chmodSync(locked, 0o000);
  try {
    await assert.rejects(reg.liveRegistration(S, fakeDeps(cfg, { alive: [706], starts: { 706: T } }).deps), (e) => e?.code === 'EACCES');
  } finally { fs.chmodSync(locked, 0o600); }
});

console.log('[第二批第 21 条:先查存活再读、单个文件上限、同时判的个数上限]');
await check('文件名里的进程号不在 → 不打开;超过 64KB 的登记(进程活着)不解析、按 unverified(会话不论);正好 64KB 照常解析', async (cfg) => {
  const S = rid();
  writeReg(cfg, '1001.json', { pid: 1001, sessionId: S, startedAt: T });
  const opened = [];
  const keep = fs.promises.open;
  fs.promises.open = function (p, ...rest) { opened.push(path.basename(String(p))); return keep.call(this, p, ...rest); };
  try {
    assert.equal(await reg.liveRegistration(S, fakeDeps(cfg, { alive: [], starts: { 1001: T } }).deps), 'none');
  } finally { fs.promises.open = keep; }
  assert.deepEqual(opened, [], '进程不在就不打开');
  const body = (pad) => JSON.stringify({ pid: 1002, sessionId: rid(), startedAt: T, pad: 'x'.repeat(pad) });
  const base = body(0).length;
  writeReg(cfg, '1002.json', body(64 * 1024 - base));
  assert.equal(fs.statSync(path.join(sessDir(cfg), '1002.json')).size, 64 * 1024);
  assert.equal(await reg.liveRegistration(S, fakeDeps(cfg, { alive: [1002], starts: { 1002: T } }).deps), 'none', '正好 64KB:照常解析(会话不符 → 忽略)');
  writeReg(cfg, '1002.json', body(64 * 1024 - base + 1));
  const f = fakeDeps(cfg, { alive: [1002], starts: { 1002: T } });
  assert.equal(await reg.liveRegistration(S, f.deps), 'unverified', '超过 64KB:不解析,按未验证');
  assert.deepEqual(f.calls.startTimeOf, [], '不解析就不取启动时刻');
  assert.equal(await reg.liveRegistration(S, fakeDeps(cfg, { alive: [] }).deps), 'none', '进程不在:超大的也不算');
  assert.equal(await reg.liveRegistration(S, { ...fakeDeps(cfg, { alive: [1002] }).deps, ownPids: [1002] }), 'none', '本后端自己起的:超大的也不算');
});
await check('目录里几千份陈旧登记:不报错、只查存活不打开;都活着时逐个判,同时在判的不超过 16 个', async (cfg) => {
  const S = rid();
  fs.mkdirSync(sessDir(cfg), { recursive: true });
  for (let i = 0; i < 3000; i += 1) fs.writeFileSync(path.join(sessDir(cfg), `${3_000_000 + i}.json`), JSON.stringify({ pid: 3_000_000 + i, sessionId: S, startedAt: T }));
  const opened = [];
  const keep = fs.promises.open;
  fs.promises.open = function (p, ...rest) { opened.push(String(p)); return keep.call(this, p, ...rest); };
  try {
    assert.equal(await reg.liveRegistration(S, { configDir: cfg }), 'none', '默认存活判断:这些进程号都不存在');
  } finally { fs.promises.open = keep; }
  assert.equal(opened.length, 0, '一个都没打开');
  let inFlight = 0; let peak = 0; let calls = 0;
  const deps = {
    configDir: cfg,
    isAlive: async () => { calls += 1; inFlight += 1; peak = Math.max(peak, inFlight); await new Promise((r) => setTimeout(r, 1)); inFlight -= 1; return true; },
    startTimeOf: async () => T + 9999,
  };
  assert.equal(await reg.liveRegistration(S, deps), 'none', '启动时刻晚于 startedAt+2000:全部忽略');
  assert.equal(calls, 3000, '每份查一次存活');
  assert.ok(peak >= 2 && peak <= 16, `同时在判的个数 ${peak}`);
});

console.log('[只打开 <数字>.json;不写日志;返回值不含登记内容;只读]');
await check('目录里的 .key、其他名字的文件、名为 <数字>.json 的目录与软链接都不打开;只读、不改任何文件;调用期间零输出', async (cfg) => {
  const S = rid();
  const legit = [writeReg(cfg, '801.json', { pid: 801, sessionId: S, startedAt: T, cwd: '/secret/cwd' }), writeReg(cfg, '802.json', { pid: 802, sessionId: rid(), startedAt: T })];
  const token = `FAKE-PEER-TOKEN-${crypto.randomBytes(8).toString('hex')}`;
  const keyFile = writeReg(cfg, `801.${crypto.randomBytes(32).toString('hex')}.key`, { peerToken: token, pidDomain: 'darwin' });
  fs.chmodSync(keyFile, 0o000); // 被打开就会 EACCES(第二道核对)
  writeReg(cfg, 'abc.json', { pid: 1, sessionId: S, startedAt: T });
  writeReg(cfg, '12.json.tmp', { pid: 1, sessionId: S, startedAt: T });
  writeReg(cfg, '1.2.json', { pid: 1, sessionId: S, startedAt: T });
  writeReg(cfg, '803.JSON', { pid: 1, sessionId: S, startedAt: T });
  fs.mkdirSync(path.join(sessDir(cfg), '99.json'));
  fs.symlinkSync(keyFile, path.join(sessDir(cfg), '77.json'));
  const snapshot = () => fs.readdirSync(sessDir(cfg)).sort().map((f) => {
    const p = path.join(sessDir(cfg), f); const st = fs.lstatSync(p);
    return [f, st.mode, st.size, st.mtimeMs, st.isFile() && f !== path.basename(keyFile) ? fs.readFileSync(p, 'utf8') : ''];
  });
  const before = JSON.stringify(snapshot());

  // 记下所有打开文件的调用
  const opened = [];
  const wrap = (obj, name) => { const orig = obj[name]; obj[name] = function (p, ...rest) { opened.push(String(p)); return orig.call(this, p, ...rest); }; return () => { obj[name] = orig; }; };
  const undo = [wrap(fs.promises, 'readFile'), wrap(fs.promises, 'open'), wrap(fs, 'readFileSync'), wrap(fs, 'openSync'), wrap(fs, 'open'), wrap(fs, 'readFile'), wrap(fs, 'createReadStream')];
  // 记下调用期间的全部输出
  const printed = [];
  const keepOut = process.stdout.write; const keepErr = process.stderr.write;
  const consoleKeys = ['log', 'info', 'warn', 'error', 'debug', 'trace'];
  const keepConsole = Object.fromEntries(consoleKeys.map((k) => [k, console[k]]));
  for (const k of consoleKeys) console[k] = (...a) => { printed.push(a.join(' ')); };
  process.stdout.write = (c, ...r) => { printed.push(String(c)); return true; };
  process.stderr.write = (c, ...r) => { printed.push(String(c)); return true; };
  const got = [];
  try {
    got.push(await reg.liveRegistration(S, fakeDeps(cfg, { alive: [801], starts: { 801: T } }).deps));
    got.push(await reg.liveRegistration(S, fakeDeps(cfg, { alive: [801], starts: { 801: null } }).deps));
    got.push(await reg.liveRegistration(S, fakeDeps(cfg, { alive: [] }).deps));
  } finally {
    for (const u of undo) u();
    process.stdout.write = keepOut; process.stderr.write = keepErr;
    for (const k of consoleKeys) console[k] = keepConsole[k];
  }
  assert.deepEqual(got, ['live', 'unverified', 'none']);
  for (const v of got) assert.ok(VERDICTS.has(v) && typeof v === 'string', '返回值只是三个固定字串之一');
  assert.deepEqual([...new Set(opened)].sort(), [legit[0]], `只打开 <数字>.json 普通文件、且文件名里的进程号活着(第二批第 21 条:802 不在,不打开),实际打开:${opened.map((p) => path.basename(p)).join(', ')}`);
  assert.ok(!opened.some((p) => p.endsWith('.key') || p.endsWith('77.json')), '.key 与软链接不打开');
  assert.deepEqual(printed, [], '调用期间没有任何输出');
  assert.equal(JSON.stringify(snapshot()), before, '登记目录逐项不变(只读;快照不读 .key 的内容)');
  fs.chmodSync(keyFile, 0o600); // 恢复权限,便于收尾删除临时目录
});

console.log('[默认实现:本机真进程]');
const sleeper = () => spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { stdio: 'ignore' });
async function deadPid() { const c = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' }); await new Promise((r) => c.on('exit', r)); return c.pid; }
await check('processAlive:本进程 true;已退出的进程、非法进程号 false', async () => {
  assert.equal(reg.processAlive(process.pid), true);
  assert.equal(reg.processAlive(await deadPid()), false);
  for (const bad of [0, -1, 1.5, '1', null, undefined, NaN]) assert.equal(reg.processAlive(bad), false, String(bad));
});
await check('processStartTime:本进程的启动时刻与 uptime 推算一致(误差在 1.5 秒内、不晚于实际);已退出的进程、非法进程号 → null', async () => {
  const expected = Date.now() - process.uptime() * 1000;
  const got = await reg.processStartTime(process.pid);
  assert.equal(typeof got, 'number', `取到启动时刻(${process.platform})`);
  assert.ok(got <= expected + 300 && got >= expected - 1500, `启动时刻 ${got} 与推算 ${Math.round(expected)} 相差 ${Math.round(got - expected)}ms`);
  assert.equal(await reg.processStartTime(await deadPid()), null);
  for (const bad of [0, -1, 1.5, '1', null]) assert.equal(await reg.processStartTime(bad), null, String(bad));
});
await check('ps 的 lstart 解析(Linux 与 macOS 没有 perl 时用):本机时区、日期一位数时两个空格、尾随空白;认不出 → null', () => {
  assert.equal(reg.__parseLstart('Thu Dec  3 10:20:30 2026     \n'), new Date(2026, 11, 3, 10, 20, 30).getTime());
  assert.equal(reg.__parseLstart('Mon Jan 12 00:00:05 2026'), new Date(2026, 0, 12, 0, 0, 5).getTime());
  for (const bad of ['', '   ', 'ps: process id too large', 'Thu Foo  3 10:20:30 2026', 'Thu Dec  3 10:20 2026', '1796310718836', null, undefined]) {
    assert.equal(reg.__parseLstart(bad), null, String(bad));
  }
});
await check('默认实现端到端:活着的进程 + 刚写的登记 → live;startedAt 早一小时(编号复用)→ none;进程结束后 → none', async (cfg) => {
  const S = rid(); const child = sleeper();
  try {
    const file = writeReg(cfg, `${child.pid}.json`, { pid: child.pid, sessionId: S, startedAt: Date.now() });
    assert.equal(await reg.liveRegistration(S, { configDir: cfg }), 'live');
    fs.writeFileSync(file, JSON.stringify({ pid: child.pid, sessionId: S, startedAt: Date.now() - 3_600_000 }));
    assert.equal(await reg.liveRegistration(S, { configDir: cfg }), 'none');
    fs.writeFileSync(file, JSON.stringify({ pid: child.pid, sessionId: S, startedAt: Date.now() }));
  } finally { child.kill('SIGKILL'); await new Promise((r) => (child.exitCode !== null || child.signalCode ? r() : child.on('exit', r))); }
  assert.equal(await reg.liveRegistration(S, { configDir: cfg }), 'none');
});

fs.rmSync(root, { recursive: true, force: true }); // 只删本次 mkdtemp 建的临时目录
const failed = results.filter((ok) => !ok).length;
console.log(`\ncheck-r223-registry: ${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
