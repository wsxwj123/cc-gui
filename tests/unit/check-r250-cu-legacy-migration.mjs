#!/usr/bin/env node
// r250 T7 —— 旧用户级 MCP 登记迁移(cu-legacy-migration.js)单测:
// 无旧登记不调用命令不写 state;旧登记 + 退出码 0 → migratedFrom='mcp-user-registration';
// 非零 / 超时 / ENOENT / 抛错不写 migratedFrom 且下次启动重试;已迁移过不重复调用;
// 移除成功后 checkLegacyRegistration 为 false;默认 spawn runner(成功/ENOENT/超时);
// 启动接入不阻塞且只尝试一次;日志不泄露 ~/.claude.json 内容。
// 全程隔离临时家目录与假 claude 脚本/注入 runner,不读写真实 ~/.claude-gui 与 ~/.claude.json。
// 跑法:node tests/unit/check-r250-cu-legacy-migration.mjs
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

const TMP = mkdtempSync(join(os.tmpdir(), 'r250-legacy-mig-'));
const HOME = join(TMP, 'home');
mkdirSync(HOME, { recursive: true });
const realUserInfo = os.userInfo;
os.userInfo = (...a) => ({ ...realUserInfo(...a), homedir: HOME });
os.homedir = () => HOME;
syncBuiltinESMExports();

const grants = await import('../../server/computer-use/cu-grants.js');
const control = await import('../../server/computer-use/cu-control.js');
const mig = await import('../../server/computer-use/cu-legacy-migration.js');
const CLAUDE_JSON = join(HOME, '.claude.json');
const STATE_JSON = join(HOME, '.claude-gui', 'cu-runtime', 'state.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const noop = () => {};

let passed = 0;
let failed = 0;
const checks = [];
function test(id, title, fn) { checks.push({ id, title, fn }); }
const readStateDisk = () => JSON.parse(readFileSync(STATE_JSON, 'utf8'));
function reset() {
  rmSync(CLAUDE_JSON, { force: true });
  rmSync(STATE_JSON, { force: true });
}
function writeLegacy() {
  writeFileSync(CLAUDE_JSON, JSON.stringify({
    mcpServers: {
      'ccgui-computer-use': { command: 'node', args: ['x', '/old/server/computer-use/mcp-server.js'], env: { API_KEY: 'SECRET-TOKEN-XYZ' } },
      other: { command: 'y' },
    },
    projects: { '/p': { note: 'SECRET-TOKEN-XYZ' } },
  }, null, 2));
}
function removeLegacyFromFile() {
  const j = JSON.parse(readFileSync(CLAUDE_JSON, 'utf8'));
  delete j.mcpServers['ccgui-computer-use'];
  writeFileSync(CLAUDE_JSON, JSON.stringify(j));
}
function spyRunner(impl) {
  const calls = [];
  const fn = async (o) => {
    calls.push(o);
    if (impl) return await impl(o);
    return { exitCode: 0 };
  };
  fn.calls = calls;
  return fn;
}

test('M1', '无旧登记:不调命令、不写 state、不改 ~/.claude.json', async () => {
  reset();
  writeFileSync(CLAUDE_JSON, JSON.stringify({ mcpServers: { other: { command: 'y' } } }));
  const before = readFileSync(CLAUDE_JSON, 'utf8');
  const runner = spyRunner();
  const r = await mig.migrateLegacyRegistration({ home: HOME, runRemove: runner, resolveClaudePath: () => '/fake/claude', log: noop });
  assert.equal(r.attempted, false);
  assert.equal(r.reason, 'no-registration');
  assert.equal(runner.calls.length, 0);
  assert.equal(existsSync(STATE_JSON), false, '不写 state.json');
  assert.equal(readFileSync(CLAUDE_JSON, 'utf8'), before);
});

test('M2', '旧登记 + 退出码 0:执行 claude mcp remove -s user ccgui-computer-use;写 migratedFrom 并保留其他状态字段;legacyRegistration 变 false', async () => {
  reset();
  writeLegacy();
  grants.writeState({ enabled: true, thirdPartyLoad: false, migratedFrom: null });
  assert.equal(await control.checkLegacyRegistration(HOME), true);
  const logs = [];
  const runner = spyRunner(() => { removeLegacyFromFile(); return { exitCode: 0 }; });
  const r = await mig.migrateLegacyRegistration({ home: HOME, runRemove: runner, resolveClaudePath: () => '/fake/claude', log: (l) => logs.push(l) });
  assert.equal(r.attempted, true);
  assert.equal(r.removed, true);
  assert.equal(r.exitCode, 0);
  assert.equal(r.migratedFrom, 'mcp-user-registration');
  assert.equal(runner.calls.length, 1);
  assert.equal(runner.calls[0].command, '/fake/claude');
  assert.deepEqual(runner.calls[0].args, ['mcp', 'remove', '-s', 'user', 'ccgui-computer-use']);
  assert.equal(runner.calls[0].timeoutMs, mig.MIGRATION_TIMEOUT_MS);
  assert.equal(mig.MIGRATION_TIMEOUT_MS, 10_000);
  assert.equal(mig.LEGACY_REMOVE_ARGS.join(' '), 'mcp remove -s user ccgui-computer-use');
  const disk = readStateDisk();
  assert.equal(disk.migratedFrom, 'mcp-user-registration');
  assert.equal(disk.enabled, true, '保留 enabled');
  assert.equal(disk.thirdPartyLoad, false, '保留 thirdPartyLoad');
  assert.equal(grants.readState().migratedFrom, 'mcp-user-registration');
  assert.equal(await control.checkLegacyRegistration(HOME), false, '移除成功后 legacyRegistration 为 false');
  assert.equal(await mig.hasLegacyRegistration(HOME), false);
  assert.ok(logs.some((l) => l.includes('[cu-legacy]')), '成功日志带 [cu-legacy] 前缀');
  assert.ok(!logs.join('\n').includes('SECRET-TOKEN-XYZ'), '日志不得泄露 ~/.claude.json 内容');
});

test('M3', '非零 / ENOENT / 超时 / runner 抛错:不写 migratedFrom、legacyRegistration 保持 true、下次启动重试成功', async () => {
  reset();
  writeLegacy();
  const logs = [];
  const log = (l) => logs.push(l);
  const failures = [
    ['exit 1', { exitCode: 1 }],
    ['ENOENT', { exitCode: null, error: 'ENOENT' }],
    ['timeout', { exitCode: null, error: 'timeout' }],
  ];
  for (const [tag, outcome] of failures) {
    const runner = spyRunner(() => outcome);
    const r = await mig.migrateLegacyRegistration({ home: HOME, runRemove: runner, resolveClaudePath: () => '/fake/claude', log });
    assert.equal(r.attempted, true, tag);
    assert.equal(r.removed, false, tag);
    assert.equal(runner.calls.length, 1, tag);
    assert.equal(existsSync(STATE_JSON), false, `${tag}:不得写 state.json`);
    assert.equal(grants.readState().migratedFrom, null, `${tag}:migratedFrom 保持 null`);
    assert.equal(await control.checkLegacyRegistration(HOME), true, `${tag}:旧登记仍在`);
  }
  const throwRunner = async () => { throw Object.assign(new Error('boom'), { code: 'EACCES' }); };
  const rt = await mig.migrateLegacyRegistration({ home: HOME, runRemove: throwRunner, resolveClaudePath: () => '/fake/claude', log });
  assert.equal(rt.removed, false);
  assert.equal(grants.readState().migratedFrom, null);
  // 日志记失败原因、不泄露配置内容
  const allLog = logs.join('\n');
  assert.ok(logs.some((l) => l.includes('exit:1')), '日志记退出码');
  assert.ok(logs.some((l) => l.includes('ENOENT')), '日志记 ENOENT');
  assert.ok(logs.some((l) => l.includes('timeout')), '日志记 timeout');
  assert.ok(!allLog.includes('SECRET-TOKEN-XYZ'), '失败日志不得泄露 ~/.claude.json 内容');
  // 下次启动重试成功
  const runnerOk = spyRunner(() => { removeLegacyFromFile(); return { exitCode: 0 }; });
  const ok = await mig.migrateLegacyRegistration({ home: HOME, runRemove: runnerOk, resolveClaudePath: () => '/fake/claude', log });
  assert.equal(ok.removed, true);
  assert.equal(readStateDisk().migratedFrom, 'mcp-user-registration');
  assert.equal(await control.checkLegacyRegistration(HOME), false);
});

test('M4', '已迁移过(migratedFrom 非空):不重复调用命令,即使旧登记仍在也不动', async () => {
  reset();
  writeLegacy();
  grants.writeState({ enabled: false, thirdPartyLoad: true, migratedFrom: 'mcp-user-registration' });
  const runner = spyRunner();
  const r = await mig.migrateLegacyRegistration({ home: HOME, runRemove: runner, resolveClaudePath: () => '/fake/claude', log: noop });
  assert.equal(r.attempted, false);
  assert.equal(r.reason, 'already-migrated');
  assert.equal(runner.calls.length, 0);
  assert.equal(readStateDisk().migratedFrom, 'mcp-user-registration');
});

test('M5', '默认 spawn runner:假脚本退出 0 写 migratedFrom;不存在的命令与超时都不写且不抛错', async () => {
  reset();
  writeLegacy();
  const okScript = join(TMP, 'claude-ok.sh');
  writeFileSync(okScript, '#!/bin/sh\nexit 0\n');
  chmodSync(okScript, 0o755);
  const rOk = await mig.migrateLegacyRegistration({ home: HOME, resolveClaudePath: () => okScript, log: noop });
  assert.equal(rOk.attempted, true);
  assert.equal(rOk.removed, true);
  assert.equal(rOk.exitCode, 0);
  assert.equal(readStateDisk().migratedFrom, 'mcp-user-registration');

  reset();
  writeLegacy();
  const rMiss = await mig.migrateLegacyRegistration({ home: HOME, resolveClaudePath: () => join(TMP, 'no-such-claude'), log: noop });
  assert.equal(rMiss.attempted, true);
  assert.equal(rMiss.removed, false);
  assert.ok(String(rMiss.reason).includes('ENOENT'), `原因应含 ENOENT,实为 ${rMiss.reason}`);
  assert.equal(existsSync(STATE_JSON), false);
  assert.equal(grants.readState().migratedFrom, null);

  reset();
  writeLegacy();
  const slowScript = join(TMP, 'claude-slow.sh');
  writeFileSync(slowScript, '#!/bin/sh\nexec sleep 5\n');
  chmodSync(slowScript, 0o755);
  const t0 = Date.now();
  const rSlow = await mig.migrateLegacyRegistration({ home: HOME, resolveClaudePath: () => slowScript, timeoutMs: 300, log: noop });
  const dt = Date.now() - t0;
  assert.equal(rSlow.attempted, true);
  assert.equal(rSlow.removed, false);
  assert.equal(rSlow.reason, 'timeout');
  assert.ok(dt < 3000, `超时应按短超时返回,实际 ${dt}ms`);
  assert.equal(existsSync(STATE_JSON), false);
  assert.equal(grants.readState().migratedFrom, null);
});

test('M6', '日志函数抛错不影响迁移结果;非字符串 exitCode 不当作成功', async () => {
  reset();
  writeLegacy();
  const runner = spyRunner(() => ({ exitCode: '0' }));
  const r = await mig.migrateLegacyRegistration({
    home: HOME, runRemove: runner, resolveClaudePath: () => '/fake/claude',
    log: () => { throw new Error('log failed'); },
  });
  assert.equal(r.removed, false, '字符串 "0" 不是退出码 0');
  assert.equal(grants.readState().migratedFrom, null);
  const runner2 = spyRunner(() => ({ exitCode: 0 }));
  const r2 = await mig.migrateLegacyRegistration({
    home: HOME, runRemove: runner2, resolveClaudePath: () => '/fake/claude',
    log: () => { throw new Error('log failed'); },
  });
  assert.equal(r2.removed, true);
  assert.equal(grants.readState().migratedFrom, 'mcp-user-registration');
});

test('M7', 'cu-control.start 接入:后台调用一次迁移、不阻塞启动、重复 start 不再调用', async () => {
  reset();
  const seen = [];
  let release = null;
  const mgr = {
    lock: null,
    lockStatusVal: { held: true, lockedByOther: null },
    runtimes: [],
    acquireLock: async () => { mgr.lock = { pid: 1, port: 1, startedAt: 't' }; return mgr.lock; },
    lockStatus: () => mgr.lockStatusVal,
    cleanupStale: async () => ({}),
    restartAll: async () => ({ restarted: 0 }),
    getRuntimes: () => [],
    releaseLock: () => {},
    stopAll: async () => ({}),
    notePermissionCheck: () => {},
  };
  const ctl = control.createComputerUseControl({
    platform: 'darwin', manager: mgr, resolveDriver: async () => null,
    probePermissions: async () => ({ ok: false, error: 'no' }),
    registerShutdownTask: null, getHomedir: () => HOME,
    runLegacyMigration: (o) => { seen.push(o); return new Promise((res) => { release = res; }); },
  });
  await ctl.start();
  await sleep(0);
  assert.equal(seen.length, 1, 'start 应触发一次迁移');
  assert.equal(seen[0].home, HOME);
  assert.equal(typeof seen[0].log, 'function');
  assert.ok(release, '迁移应已开始且处于挂起状态(start 未等待它)');
  release({ attempted: true, removed: true });
  await sleep(0);
  await ctl.start();
  await sleep(0);
  assert.equal(seen.length, 1, '重复 start 不再调用迁移');
});

for (const c of checks) {
  try {
    await c.fn();
    passed += 1;
    console.log(`ok   ${c.id} ${c.title}`);
  } catch (e) {
    failed += 1;
    console.log(`FAIL ${c.id} ${c.title}\n     ${String(e.message).split('\n').slice(0, 3).join(' ')}`);
  }
}
try { rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
console.log(`\ncheck-r250-cu-legacy-migration: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
