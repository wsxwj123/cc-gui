// r249a 安全审查:改命令行配置 .claude.json 的唯一入口 updateClaudeConfig 的两道保护。
// · 重要 1:配置文件(是链接时为链接目标)只读(0444)→ WRITE_FAILED,内容、权限、链接都不变,不留临时文件、锁已放掉;
//   不用写(mutate 返回 false)时照常返回 false,不报错。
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
