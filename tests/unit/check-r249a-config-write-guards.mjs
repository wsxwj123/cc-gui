// r249a 安全审查:改命令行配置 .claude.json 的唯一入口 updateClaudeConfig 的两道保护。
// · 重要 1:配置文件(是链接时为链接目标)只读(0444)→ WRITE_FAILED,内容、权限、链接都不变,不留临时文件、锁已放掉;
//   不用写(mutate 返回 false)时照常返回 false,不报错。
// · 重要 2 与建议 2:超过 10 秒的旧锁清不掉(普通文件、非空目录)时,在限定时间内报 CONFIG_LOCKED,期间按间隔等待、不空转;
//   未过期的锁不动;过期的空目录锁照常清掉并写入。三个报 CONFIG_LOCKED 的用例并发跑,共约 5 秒。
// 每个用例用自己的临时目录,配置路径显式传入;隔离家目录。
// 用 node:test 写;直接 `node tests/unit/check-r249a-config-write-guards.mjs` 运行,任一用例失败时退出码为 1。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r249a-cfgguard-')));
const HOME = path.join(root, 'home');
fs.mkdirSync(HOME, { recursive: true });
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
delete process.env.CLAUDE_CONFIG_DIR;

const wt = await import('../../server/services/workspace-trust.js');

let n = 0;
const freshDir = () => { const d = path.join(root, `case-${n += 1}`); fs.mkdirSync(d); return d; };
const ORIGINAL = '{\n  "keep": 1\n}\n';
const modeOf = (p) => fs.statSync(p).mode & 0o777;

test('只读的配置文件(0444):WRITE_FAILED,内容与权限不变,无临时文件,锁已放掉', async () => {
  const dir = freshDir();
  const cfg = path.join(dir, '.claude.json');
  fs.writeFileSync(cfg, ORIGINAL);
  fs.chmodSync(cfg, 0o444);
  await assert.rejects(wt.updateClaudeConfig((o) => { o.added = true; }, { configPath: cfg }),
    (e) => e instanceof wt.TrustError && e.code === 'WRITE_FAILED' && e.status === 500);
  assert.equal(fs.readFileSync(cfg, 'utf8'), ORIGINAL);
  assert.equal(modeOf(cfg), 0o444);
  assert.deepEqual(fs.readdirSync(dir), ['.claude.json']);
});

test('配置路径是链接、链接目标只读:WRITE_FAILED,链接保留,目标内容与权限不变', async () => {
  const dir = freshDir();
  const real = path.join(dir, 'real.json');
  const cfg = path.join(dir, '.claude.json');
  fs.writeFileSync(real, ORIGINAL);
  fs.chmodSync(real, 0o444);
  fs.symlinkSync(real, cfg);
  await assert.rejects(wt.updateClaudeConfig((o) => { o.added = true; }, { configPath: cfg }),
    (e) => e instanceof wt.TrustError && e.code === 'WRITE_FAILED');
  assert.equal(fs.lstatSync(cfg).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(real, 'utf8'), ORIGINAL);
  assert.equal(modeOf(real), 0o444);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['.claude.json', 'real.json']);
});

test('只读但不用写(mutate 返回 false):照常返回 false;可写的文件照常写入并保留权限', async () => {
  const dir = freshDir();
  const ro = path.join(dir, 'ro.json');
  fs.writeFileSync(ro, ORIGINAL);
  fs.chmodSync(ro, 0o444);
  assert.equal(await wt.updateClaudeConfig(() => false, { configPath: ro }), false);
  const rw = path.join(dir, 'rw.json');
  fs.writeFileSync(rw, ORIGINAL, { mode: 0o600 });
  fs.chmodSync(rw, 0o600);
  assert.equal(await wt.updateClaudeConfig((o) => { o.added = true; }, { configPath: rw }), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(rw, 'utf8')), { keep: 1, added: true });
  assert.equal(modeOf(rw), 0o600);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['ro.json', 'rw.json']);
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LONG_AGO = new Date(Date.now() - 60_000);
/** 跑一次写入,最多等 LOCK_WAIT_MS + 3 秒(改前的空转永不返回):返回 { err, ms, timedOut } */
async function timedUpdate(cfg) {
  const t0 = Date.now();
  const p = wt.updateClaudeConfig((o) => { o.added = true; }, { configPath: cfg }).then(() => null, (e) => e);
  const r = await Promise.race([p, sleep(wt.LOCK_WAIT_MS + 3000).then(() => 'timeout')]);
  return { err: r === 'timeout' ? null : r, ms: Date.now() - t0, timedOut: r === 'timeout' };
}

test('清不掉的旧锁(普通文件、非空目录)与未过期的锁:限定时间内报 CONFIG_LOCKED,锁原样保留,不空转', async () => {
  const dir = freshDir();
  const mk = (name) => { const cfg = path.join(dir, `${name}.json`); fs.writeFileSync(cfg, ORIGINAL); return cfg; };
  const fileCfg = mk('file');
  fs.writeFileSync(`${fileCfg}.lock`, 'x');
  fs.utimesSync(`${fileCfg}.lock`, LONG_AGO, LONG_AGO);
  const fullCfg = mk('full');
  fs.mkdirSync(`${fullCfg}.lock`);
  fs.writeFileSync(path.join(`${fullCfg}.lock`, 'inner'), 'x');
  fs.utimesSync(`${fullCfg}.lock`, LONG_AGO, LONG_AGO);
  const freshCfg = mk('fresh');
  fs.mkdirSync(`${freshCfg}.lock`);
  const freshIno = fs.statSync(`${freshCfg}.lock`).ino;
  const cpu0 = process.cpuUsage();
  const results = await Promise.all([fileCfg, fullCfg, freshCfg].map(timedUpdate));
  const cpu = process.cpuUsage(cpu0);
  for (const [i, r] of results.entries()) {
    assert.equal(r.timedOut, false, `第 ${i + 1} 个没有在限定时间内返回`);
    assert.equal(r.err?.code, 'CONFIG_LOCKED', `第 ${i + 1} 个:${r.err?.code}`);
    assert.equal(r.err?.status, 423);
    assert.ok(r.ms >= wt.LOCK_WAIT_MS - 100 && r.ms <= wt.LOCK_WAIT_MS + 2000, `第 ${i + 1} 个用了 ${r.ms} 毫秒`);
  }
  // 三个并发等待约 5 秒;按 50 毫秒间隔等待只用很少的处理器时间(改前空转会占满一个核)
  assert.ok((cpu.user + cpu.system) / 1000 < 1500, `处理器时间 ${Math.round((cpu.user + cpu.system) / 1000)} 毫秒`);
  assert.equal(fs.readFileSync(`${fileCfg}.lock`, 'utf8'), 'x');
  assert.deepEqual(fs.readdirSync(`${fullCfg}.lock`), ['inner']);
  assert.equal(fs.statSync(`${freshCfg}.lock`).ino, freshIno);
  for (const cfg of [fileCfg, fullCfg, freshCfg]) assert.equal(fs.readFileSync(cfg, 'utf8'), ORIGINAL);
});

test('过期的空目录锁:清掉后照常写入,锁放掉', async () => {
  const dir = freshDir();
  const cfg = path.join(dir, '.claude.json');
  fs.writeFileSync(cfg, ORIGINAL);
  fs.mkdirSync(`${cfg}.lock`);
  fs.utimesSync(`${cfg}.lock`, LONG_AGO, LONG_AGO);
  const r = await timedUpdate(cfg);
  assert.equal(r.err, null, r.err?.code);
  assert.ok(r.ms < 1000, `用了 ${r.ms} 毫秒`);
  assert.deepEqual(JSON.parse(fs.readFileSync(cfg, 'utf8')), { keep: 1, added: true });
  assert.equal(fs.existsSync(`${cfg}.lock`), false);
});
