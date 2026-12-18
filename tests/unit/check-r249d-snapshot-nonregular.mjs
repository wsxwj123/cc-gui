// r249d:后端启动时的信任快照(server/index.js 在监听端口之前 await ensureTrustInit())不被会话目录里不是普通文件的东西卡住。
// 起因:r184 验收 U1 在会话目录放命名管道 pipe.jsonl,r249a 之后后端 40 秒不就绪 —— 快照读登记 cwd 时阻塞方式打开命名管道,
// 一直等写端。覆盖:parseJsonl 的 regularOnly;registeredCwdOnDisk 跳过命名管道 / 设备文件形态的 .jsonl 与 .cgui-meta.json;
// snapshotLegacy 遇命名管道照常完成、整次限时到期返回已读完的部分;记录文件是命名管道时 ensureTrustInit 不卡住(按读不出 = 空表)。
// 隔离家目录在导入被测模块之前设好;全程不起命令行。仅 macOS / Linux(Windows 没有 mkfifo)。
// 用 node:test 写;直接 `node tests/unit/check-r249d-snapshot-nonregular.mjs` 运行,任一用例失败时退出码为 1。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const skip = process.platform === 'win32' ? 'Windows 没有命名管道的 mkfifo' : false;
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r249d-unit-')));
const HOME = path.join(root, 'home');
fs.mkdirSync(HOME, { recursive: true });
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
delete process.env.CLAUDE_CONFIG_DIR;

const { parseJsonl } = await import('../../server/utils/jsonl-parser.js');
const { registeredCwdOnDisk } = await import('../../server/utils/safe-path.js');
const wt = await import('../../server/services/workspace-trust.js');

function mkfifo(p) {
  const r = spawnSync('mkfifo', [p], { encoding: 'utf8' });
  assert.equal(r.status, 0, `夹具:mkfifo ${p} 应成功,stderr:${r.stderr}`);
}
// 收尾:给命名管道接一个写端再关上。被测代码若仍卡在打开它(修复前的行为),这样能放开,用例进程可以退出。
function releaseFifo(p) {
  try { fs.closeSync(fs.openSync(p, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK)); } catch { /* 没有读端在等 */ }
}
// 限时等待:超时即判失败,被测调用卡住时用例不跟着挂住。
function within(promise, ms, what) {
  let timer;
  const expire = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} 超过 ${ms} 毫秒未返回(卡住了)`)), ms); });
  return Promise.race([promise, expire]).finally(() => clearTimeout(timer));
}
const line = (o) => `${JSON.stringify(o)}\n`;
const ago = (ms) => new Date(Date.now() - ms);

test('parseJsonl regularOnly:命名管道、指向设备文件的链接立即以 ENOTREG 拒绝;目录 EISDIR;空文件 [];普通文件与默认读法结果相同', { skip }, async () => {
  const dir = fs.mkdtempSync(path.join(root, 'pj-'));
  const fifo = path.join(dir, 'pipe.jsonl');
  mkfifo(fifo);
  try {
    await assert.rejects(within(parseJsonl(fifo, { limit: 10, regularOnly: true }), 3000, '读命名管道'), (e) => e.code === 'ENOTREG');
  } finally { releaseFifo(fifo); }
  const zero = path.join(dir, 'zero.jsonl');
  fs.symlinkSync('/dev/zero', zero);
  await assert.rejects(within(parseJsonl(zero, { limit: 10, regularOnly: true }), 3000, '读 /dev/zero'), (e) => e.code === 'ENOTREG');
  await assert.rejects(parseJsonl(dir, { regularOnly: true }), (e) => e.code === 'EISDIR');
  const empty = path.join(dir, 'empty.jsonl');
  fs.writeFileSync(empty, '');
  assert.deepEqual(await parseJsonl(empty, { regularOnly: true }), []);
  const file = path.join(dir, 's.jsonl');
  fs.writeFileSync(file, ['{"a":1}', 'bad', '', '  ', '{"cwd":"/x"}', '{"b":2}\r', '3', '{"tail":true}'].join('\n'));
  for (const opts of [{}, { limit: 2 }, { skip: 1 }, { limit: 10 }, { skip: 2, limit: 2 }]) {
    assert.deepEqual(await parseJsonl(file, { ...opts, regularOnly: true }), await parseJsonl(file, opts), `选项 ${JSON.stringify(opts)}`);
  }
  const ctl = new AbortController();
  ctl.abort();
  await assert.rejects(parseJsonl(file, { regularOnly: true, signal: ctl.signal }), (e) => e.name === 'AbortError');
  const ctl2 = new AbortController();
  const pending = parseJsonl(file, { regularOnly: true, signal: ctl2.signal });
  ctl2.abort(); // 异步打开期间中止
  await assert.rejects(pending, (e) => e.name === 'AbortError');
});

test('registeredCwdOnDisk:更新的 .jsonl 是命名管道或指向 /dev/zero 的链接、.cgui-meta.json 是命名管道 → 都跳过,取普通会话记录的 cwd', { skip }, async () => {
  const pd = fs.mkdtempSync(path.join(root, 'proj-'));
  const sess = path.join(pd, 'sess-a.jsonl');
  fs.writeFileSync(sess, line({ type: 'summary' }) + line({ type: 'user', cwd: '/work/a', sessionId: 'sess-a' }));
  fs.utimesSync(sess, ago(60_000), ago(60_000));
  const fifo = path.join(pd, 'pipe.jsonl');
  mkfifo(fifo);
  fs.symlinkSync('/dev/zero', path.join(pd, 'zero.jsonl'));
  const meta = path.join(pd, '.cgui-meta.json');
  mkfifo(meta);
  try {
    assert.equal(await within(registeredCwdOnDisk(pd), 3000, 'registeredCwdOnDisk'), '/work/a');
  } finally { releaseFifo(fifo); releaseFifo(meta); }
  // 只有命名管道、没有普通会话记录 → 取不到登记(null),不卡住
  const only = fs.mkdtempSync(path.join(root, 'proj-only-'));
  mkfifo(path.join(only, 'p.jsonl'));
  try {
    assert.equal(await within(registeredCwdOnDisk(only), 3000, 'registeredCwdOnDisk(只有命名管道)'), null);
  } finally { releaseFifo(path.join(only, 'p.jsonl')); }
});

test('snapshotLegacy:会话目录里有命名管道时照常完成,收下有普通会话记录的工作区,只有命名管道的目录不收', { skip }, async () => {
  const projects = path.join(root, 'snap-projects');
  const wsA = fs.mkdtempSync(path.join(root, 'ws-a-'));
  const wsB = fs.mkdtempSync(path.join(root, 'ws-b-'));
  const dirA = path.join(projects, 'dir-a');
  const dirB = path.join(projects, 'dir-fifo-only');
  const dirC = path.join(projects, 'dir-c');
  for (const d of [dirA, dirB, dirC]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(dirA, 's1.jsonl'), line({ type: 'user', cwd: wsA }));
  fs.utimesSync(path.join(dirA, 's1.jsonl'), ago(60_000), ago(60_000));
  fs.writeFileSync(path.join(dirC, 's2.jsonl'), line({ type: 'user', cwd: wsB }));
  const fifos = [path.join(dirA, 'pipe.jsonl'), path.join(dirB, 'pipe.jsonl')];
  fifos.forEach(mkfifo);
  try {
    const got = await within(wt.snapshotLegacy({ home: HOME, projectsDir: projects }), 5000, 'snapshotLegacy');
    assert.deepEqual([...got].sort(), [wsA, wsB].sort());
  } finally { fifos.forEach(releaseFifo); }
});

test('snapshotLegacy:整次限时到期即返回已读完的部分,卡住的那一个及其后的目录不收;限时为 0 时什么都不读', async () => {
  const projects = path.join(root, 'snap-timeout');
  const ws = {};
  for (const n of ['d1', 'd2', 'd3']) {
    fs.mkdirSync(path.join(projects, n), { recursive: true });
    ws[n] = fs.mkdtempSync(path.join(root, `ws-${n}-`));
  }
  const order = [];
  const cwdOf = (dir) => {
    order.push(path.basename(dir));
    return order.length === 2 ? new Promise(() => {}) : Promise.resolve(ws[path.basename(dir)]); // 第二个读到的目录卡住
  };
  const t0 = Date.now();
  const got = await within(wt.snapshotLegacy({ home: HOME, projectsDir: projects, timeoutMs: 300, cwdOf }), 3000, 'snapshotLegacy(限时)');
  const took = Date.now() - t0;
  assert.deepEqual(got, [ws[order[0]]], `只收第一个读完的目录;实际读取顺序 ${order.join(',')}`);
  assert.equal(order.length, 2, '卡住之后不再读后面的目录');
  assert.ok(took >= 250 && took < 2000, `应在限时(300 毫秒)前后返回,实际 ${took} 毫秒`);
  let called = 0;
  assert.deepEqual(await wt.snapshotLegacy({ home: HOME, projectsDir: projects, timeoutMs: 0, cwdOf: () => { called += 1; return ws.d1; } }), []);
  assert.equal(called, 0);
});

test('记录文件 ~/.claude-gui/workspace-trust.json 是命名管道:ensureTrustInit 不卡住(按读不出处理,不重拍、不覆盖)', { skip }, async () => {
  const rec = path.join(HOME, '.claude-gui', 'workspace-trust.json');
  fs.mkdirSync(path.dirname(rec), { recursive: true });
  mkfifo(rec);
  try {
    await within(wt.ensureTrustInit(), 3000, 'ensureTrustInit');
  } finally { releaseFifo(rec); }
  assert.ok(fs.lstatSync(rec).isFIFO(), '记录文件应保持原样(仍是命名管道)');
});
