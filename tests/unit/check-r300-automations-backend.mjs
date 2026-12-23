// r300-automations 后端白盒全面单测（PKG-1 ~ PKG-5 + 门禁 E3 & E4）
// 覆盖：Cron/DST/2100/缓存64/性能、原子写与Win32重试、E4 4条件信任与软链逃逸/Win路径归一、
// Store 零写盘/损坏备份/200条去重裁剪/DTO/递归原型污染/I6确认、
// E3 headless/xsession 隔离/fail-closed/3s硬收敛/onTurnStart补停/防复活/先脱敏后截断、
// Scheduler 单飞防双发/零启用毁定时/停机早退/宽限窗、以及低版本CLI Worktree + DELETE body 200。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { registerR151bSdkStub } from './helpers/r151b-sdk-stub.mjs';
import { pretrustInProcess } from './helpers/pretrust.mjs';

const ROOT_TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r300-be-unit-')));
const HOME_DIR = path.join(ROOT_TMP, 'home');
const BIN_DIR = path.join(ROOT_TMP, 'bin');
const WORK_DIR = path.join(HOME_DIR, 'work');
for (const d of [
  path.join(HOME_DIR, '.claude', 'projects'),
  path.join(HOME_DIR, '.claude', 'sessions'),
  path.join(HOME_DIR, '.claude-gui'),
  BIN_DIR,
  WORK_DIR,
]) {
  fs.mkdirSync(d, { recursive: true });
}
const FAKE_VER_FILE = path.join(ROOT_TMP, 'fake-cli-ver');
fs.writeFileSync(FAKE_VER_FILE, '2.1.345 (Claude Code)');
fs.writeFileSync(
  path.join(BIN_DIR, 'claude'),
  [
    '#!/bin/sh',
    `if [ "$1" = "--version" ]; then cat "${FAKE_VER_FILE}"; exit 0; fi`,
    'if [ "$1" = "--help" ]; then echo "Usage: claude [options]"; exit 0; fi',
    'exit 1',
    '',
  ].join('\n'),
  { mode: 0o755 },
);

process.env.HOME = HOME_DIR;
process.env.USERPROFILE = HOME_DIR;
process.env.PATH = `${BIN_DIR}${path.delimiter}/usr/bin:/bin`;
process.env.CGUI_DISABLE_FILE_WATCHER = '1';
for (const k of Object.keys(process.env)) if (/^ANTHROPIC_/.test(k)) delete process.env[k];

registerR151bSdkStub();
const sdkCalls = globalThis.__r151bSdkCalls;
const sdkCtl = (globalThis.__r151bSdkControl = {});

const cron = await import('../../server/utils/cron.js');
const atomicJson = await import('../../server/utils/atomic-json.js');
const wtOps = await import('../../server/services/worktree-ops.js');
const trust = await import('../../server/services/workspace-trust.js');
const sessionReader = await import('../../server/services/session-reader.js');
const store = await import('../../server/services/automations-store.js');
const chat = await import('../../server/routes/chat.js');
const perms = await import('../../server/routes/permissions.js');
const xs = await import('../../server/services/xsession.js');
const runner = await import('../../server/services/automations-runner.js');
const scheduler = await import('../../server/services/automations-scheduler.js');
const { default: autoRoutes, automationsBodyErrorHandler } = await import('../../server/routes/automations.js');
const { default: express } = await import('express');

test.after(() => {
  try { scheduler.stopAutomationsScheduler(); } catch {}
  try { xs.syncXsRuntimeHooks(false); } catch {}
  try { chat.closeAllPersistentProcesses(); } catch {}
  try { fs.rmSync(ROOT_TMP, { recursive: true, force: true }); } catch {}
});

function initGitRepo(dir, { withCommit = true } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['-C', dir, 'init', '-b', 'main']);
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'R300 Unit']);
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'r300@example.com']);
  if (withCommit) {
    fs.writeFileSync(path.join(dir, 'README.md'), '# unit\n');
    execFileSync('git', ['-C', dir, 'add', 'README.md']);
    execFileSync('git', ['-C', dir, 'commit', '-m', 'init']);
  }
}

// ── PKG-1: Cron 解析、DST、2100、缓存上限 64、性能与中文摘要 ──────────────────
test('PKG-1: Cron 跨月/闰年/2100/DOM+DOW/0&7/不可达/非整小时与 DST 全部精准', () => {
  // 不可达静态拒绝与 6 段拒绝
  for (const bad of ['0 9 30 2 *', '0 9 31 4 *', '0 0 9 * * *', '*/0 * * * *', '60 * * * *', '0 9 5-2 * *']) {
    assert.throws(() => cron.parseCron(bad), (e) => e.code === 'AUTO_INVALID_CRON', `应拒绝: ${bad}`);
  }
  // 无效时区
  assert.throws(() => cron.nextCronRun('0 9 * * *', Date.now(), 'Mars/Olympus'), (e) => e.code === 'AUTO_INVALID_TIMEZONE');

  // DOM+DOW 并集可达（2/30 与周一并集命中 2 月周一）
  const unionMs = cron.nextCronRun('0 9 30 2 1', Date.parse('2026-02-01T00:00:00Z'), 'UTC');
  assert.equal(new Date(unionMs).toISOString(), '2026-02-02T09:00:00.000Z');

  // 跨月 1/31 -> 3/31
  const m31 = cron.nextCronRun('0 9 31 * *', Date.parse('2026-02-01T00:00:00Z'), 'UTC');
  assert.equal(new Date(m31).toISOString(), '2026-03-31T09:00:00.000Z');

  // 闰年 2025 -> 2028-02-29；跨世纪非闰年 2096 -> 2104-02-29（跳过 2100）
  assert.equal(new Date(cron.nextCronRun('0 9 29 2 *', Date.parse('2025-03-01T00:00:00Z'), 'UTC')).toISOString(), '2028-02-29T09:00:00.000Z');
  assert.equal(new Date(cron.nextCronRun('0 9 29 2 *', Date.parse('2096-03-01T00:00:00Z'), 'UTC')).toISOString(), '2104-02-29T09:00:00.000Z');

  // 0/7 与 5-7 周末兼容
  const p57 = cron.parseCron('0 9 * * 5-7');
  assert.deepEqual(p57.dows, [0, 5, 6]);

  // America/New_York 春季跳时（2026-03-08 缺 02:30 -> 次日 02:30 EDT = 06:30Z）
  assert.equal(
    new Date(cron.nextCronRun('30 2 * * *', Date.parse('2026-03-08T06:00:00Z'), 'America/New_York')).toISOString(),
    '2026-03-09T06:30:00.000Z',
  );
  // America/New_York 秋季回拨（2026-11-01 重复 01:30 -> 仅首次 EDT 05:30Z，下次次日 EST 06:30Z）
  const f1 = cron.nextCronRun('30 1 * * *', Date.parse('2026-11-01T05:00:00Z'), 'America/New_York');
  assert.equal(new Date(f1).toISOString(), '2026-11-01T05:30:00.000Z');
  const f2 = cron.nextCronRun('30 1 * * *', f1, 'America/New_York');
  assert.equal(new Date(f2).toISOString(), '2026-11-02T06:30:00.000Z');
  // 反向 prevCronRun 在回拨第二遍内可找到已发生的首次 01:30 EDT
  assert.equal(
    new Date(cron.prevCronRun('30 1 * * *', Date.parse('2026-11-01T06:15:00Z'), 'America/New_York')).toISOString(),
    '2026-11-01T05:30:00.000Z',
  );

  // 非整小时偏移时区（Asia/Kolkata +05:30, Asia/Kathmandu +05:45, Australia/Lord_Howe 30m DST）
  assert.equal(
    new Date(cron.nextCronRun('0 9 * * *', Date.parse('2026-05-01T00:00:00Z'), 'Asia/Kolkata')).toISOString(),
    '2026-05-01T03:30:00.000Z',
  );
  assert.equal(
    new Date(cron.nextCronRun('0 9 * * *', Date.parse('2026-05-01T00:00:00Z'), 'Asia/Kathmandu')).toISOString(),
    '2026-05-01T03:15:00.000Z',
  );
  const lh1 = cron.nextCronRun('45 1 * * *', Date.parse('2026-04-04T14:00:00Z'), 'Australia/Lord_Howe');
  assert.equal(new Date(lh1).toISOString(), '2026-04-04T14:45:00.000Z');
  assert.equal(new Date(cron.nextCronRun('45 1 * * *', lh1, 'Australia/Lord_Howe')).toISOString(), '2026-04-05T15:15:00.000Z');

  // 中文摘要
  assert.equal(cron.describeScheduleZh({ scheduleType: 'cron', cronExpr: '0 9 * * 1-5', timezone: 'Asia/Shanghai' }), '工作日 09:00');
  assert.equal(cron.describeScheduleZh({ scheduleType: 'cron', cronExpr: '30 18 * * 1,3,5', timezone: 'Asia/Shanghai' }), '每周一、三、五 18:30');

  // 时区缓存硬上限 64（且非法时区不写入缓存）
  cron._clearDtfCacheForTest();
  for (let i = 0; i < 10; i += 1) {
    assert.equal(cron.isValidTimeZone(`Invalid/Zone_${i}`), false);
  }
  assert.equal(cron._getDtfCacheSizeForTest(), 0);
  const tzs = Intl.supportedValuesOf('timeZone').slice(0, 80);
  for (const tz of tzs) cron.nextCronRun('0 9 * * *', Date.now(), tz);
  assert.equal(cron._getDtfCacheSizeForTest(), cron.DTF_CACHE_MAX);

  // 性能：< 5ms/次
  const t0 = performance.now();
  for (let i = 0; i < 200; i += 1) cron.nextCronRun('0 9 29 2 *', Date.parse('2096-03-01T00:00:00Z'), 'America/New_York');
  const avgMs = (performance.now() - t0) / 200;
  assert.ok(avgMs < 5, `单次平均耗时应 < 5ms，实际 ${avgMs.toFixed(3)}ms`);
});

test('PKG-1: atomicWriteText 0600 权限与模拟 win32 EBUSY 3 次重试', async () => {
  const dir = path.join(ROOT_TMP, 'atomic-test');
  const file = path.join(dir, 'sample.json');
  await atomicJson.atomicWriteText(file, '{"ok":true}\n', { mode: 0o600, dirMode: 0o700 });
  assert.equal(fs.readFileSync(file, 'utf8'), '{"ok":true}\n');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  let attempts = 0;
  await atomicJson.atomicWriteText(file, '{"retried":true}\n', {
    platform: 'win32',
    retryDelayMs: 5,
    renameImpl: async (src, dst) => {
      attempts += 1;
      if (attempts <= 2) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      await fs.promises.rename(src, dst);
    },
  });
  assert.equal(attempts, 3);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"retried":true}\n');
});

// ── PKG-2: 门禁 E4 —— 4 条件信任、软链逃逸拦截、未登记路径拦截、Win32 路径归一 ─
test('PKG-2 (E4): 真实 Git + 低版本 CLI 4 条件放行正常托管树、拦截软链逃逸与未登记目录，且外部零放宽', async () => {
  const repo = path.join(HOME_DIR, 'e4-repo');
  const outside = path.join(ROOT_TMP, 'e4-outside');
  initGitRepo(repo);
  fs.mkdirSync(outside, { recursive: true });

  fs.writeFileSync(FAKE_VER_FILE, '2.1.318 (Claude Code)');
  trust._resetTrustStateForTest();
  const tr = await trust.trustWorkspace(repo, repo);
  assert.equal(tr.source, 'cc-gui');

  const created = await wtOps.createManagedWorktree({ cwd: repo, name: 'auto-e4-valid', requireHead: true });
  assert.ok(wtOps.isValidCommitSha(created.baseHead));

  // 低版本下外部直接 workspaceTrustGate(wtPath) 拒返 403
  assert.equal((await trust.workspaceTrustGate(created.path, { fresh: true }))?.status, 403);

  // 内部 4 条件核验通过并使 isTrustedSync 放行
  const okRes = await trust.isManagedWorktreeTrustedForInternal({ mainCwd: repo, wtPath: created.path });
  assert.equal(okRes.trusted, true);
  assert.equal(trust.isTrustedSync(created.path), true);
  // 外部门禁依然拒返 403（零放宽）
  assert.equal((await trust.workspaceTrustGate(created.path, { fresh: true }))?.status, 403);

  // 仓外软链逃逸拦截
  const evilLink = path.join(path.dirname(created.path), 'auto-e4-symlink');
  fs.symlinkSync(outside, evilLink);
  const linkRes = await trust.isManagedWorktreeTrustedForInternal({ mainCwd: repo, wtPath: evilLink });
  assert.equal(linkRes.trusted, false);

  // 未登记目录拦截
  const unreg = path.join(path.dirname(created.path), 'auto-e4-unregistered');
  fs.mkdirSync(unreg);
  const unregRes = await trust.isManagedWorktreeTrustedForInternal({ mainCwd: repo, wtPath: unreg });
  assert.equal(unregRes.trusted, false);
  assert.equal(unregRes.reason, 'not_registered_worktree');

  // 模拟 win32 盘符大小写 + 反斜杠
  assert.equal(
    wtOps.normPath('C:/Users/Alice/Repo-Worktrees/auto-1/', 'win32'),
    wtOps.normPath('c:\\users\\alice\\repo-worktrees\\auto-1', 'win32'),
  );
  assert.equal(sessionReader.isInternalWorktreePath('D:\\Proj\\repo-worktrees\\auto-abc123', []), true);
  const winRes = await trust.isManagedWorktreeTrustedForInternal({
    mainCwd: 'C:/Users/Alice/Repo',
    wtPath: 'c:\\users\\alice\\repo-worktrees\\auto-win',
    platform: 'win32',
    home: 'C:\\Users\\Alice',
    findGitRootFn: async () => 'C:\\Users\\Alice\\Repo',
    realpathFn: async (p) => p.replace(/\//g, '\\'),
    statFn: async () => ({ isDirectory: () => true }),
    checkPathFn: async () => ({ ok: true }),
    listWorktreesFn: async () => [{ path: 'C:/Users/Alice/Repo-worktrees/auto-win', branch: 'gui/auto-win' }],
    trustGateFn: async () => null,
  });
  assert.equal(winRes.trusted, true);

  // 恢复高版本 CLI 并重置信任状态
  fs.writeFileSync(FAKE_VER_FILE, '2.1.345 (Claude Code)');
  trust._resetTrustStateForTest();
});

// ── PKG-3: Store 零写盘、损坏备份、去重保护 200 条裁剪、DTO、递归原型污染、I6 确认 ─
test('PKG-3: Store 零任务不建文件、损坏自愈备份、去重裁剪 <=200、DTO 纯净、递归原型污染与 bypass 二次确认', async () => {
  const isoHome = path.join(ROOT_TMP, 'store-home');
  fs.mkdirSync(isoHome, { recursive: true });
  const prevHome = process.env.HOME;
  process.env.HOME = isoHome;
  process.env.USERPROFILE = isoHome;
  try {
    // 1. 零任务冷启动不建文件
    const boot0 = await store.loadPersistedForBoot();
    assert.equal(boot0.hadFiles, false);
    assert.equal(fs.existsSync(store.tasksFilePath()), false);
    assert.equal(fs.existsSync(store.runsFilePath()), false);

    // 2. 递归原型污染拦截，普通对象放行
    assert.equal(store.hasPrototypePollution({ a: 1, b: [{ c: 2 }] }), false);
    assert.equal(store.hasPrototypePollution(JSON.parse('{"__proto__":{"polluted":1}}')), true);
    assert.equal(store.hasPrototypePollution(JSON.parse('{"x":{"arr":[{"constructor":{}}]}}')), true);
    assert.equal(store.hasPrototypePollution(JSON.parse('{"x":{"prototype":1}}')), true);

    // 3. I6 bypassPermissions 新建/切入/改 cwd 或 prompt 强制严格布尔 confirmBypass === true
    const baseInput = { name: 'n', prompt: 'p1', cwd: WORK_DIR, scheduleType: 'cron', cronExpr: '0 9 * * *' };
    assert.throws(
      () => store.validateTaskInput({ ...baseInput, permissionMode: 'bypassPermissions', confirmBypass: 'true' }, { isCreate: true }),
      (e) => e.code === 'AUTO_BYPASS_CONFIRM_REQUIRED',
    );
    const createdBypass = store.validateTaskInput({ ...baseInput, permissionMode: 'bypassPermissions', confirmBypass: true }, { isCreate: true });
    assert.equal(createdBypass.permissionMode, 'bypassPermissions');
    // 已是 bypass 任务仅改 name 无需确认
    const renameOk = store.validateTaskInput({ name: 'renamed' }, { isCreate: false, existingTask: createdBypass });
    assert.equal(renameOk.name, 'renamed');
    // 改 prompt 未传 confirmBypass=true → 拦截
    assert.throws(
      () => store.validateTaskInput({ prompt: 'p2' }, { isCreate: false, existingTask: createdBypass }),
      (e) => e.code === 'AUTO_BYPASS_CONFIRM_REQUIRED',
    );
    // 改 cwd 未传 confirmBypass=true → 拦截
    assert.throws(
      () => store.validateTaskInput({ cwd: HOME_DIR }, { isCreate: false, existingTask: createdBypass }),
      (e) => e.code === 'AUTO_BYPASS_CONFIRM_REQUIRED',
    );

    // 4. 200 条滚动裁剪：同一物理路径 210 条 retained 仅保护最新 1 条 + 2 条独立 retained + 1 条 running
    const runs = [];
    const baseMs = 1700000000000;
    for (let i = 0; i < 210; i += 1) {
      runs.push({
        id: `shared-${i}`,
        taskId: 't-share',
        status: 'succeeded',
        phase: 'done',
        startedAt: new Date(baseMs + i * 1000).toISOString(),
        read: i < 150,
        archived: i < 80,
        worktree: { path: '/tmp/repo-worktrees/auto-shared', status: 'retained' },
      });
    }
    runs.push(
      {
        id: 'solo-1', taskId: 't1', status: 'succeeded', phase: 'done',
        startedAt: new Date(baseMs - 5000).toISOString(), read: true, archived: true,
        worktree: { path: '/tmp/repo-worktrees/auto-solo1', status: 'retained' },
      },
      {
        id: 'solo-2', taskId: 't2', status: 'succeeded', phase: 'done',
        startedAt: new Date(baseMs - 4000).toISOString(), read: true, archived: true,
        worktree: { path: '/tmp/repo-worktrees/auto-solo2', status: 'retained' },
      },
      {
        id: 'active-run', taskId: 't3', status: 'running', phase: 'executing',
        startedAt: new Date(baseMs - 9000).toISOString(), read: true, archived: false,
        worktree: null,
      },
    );
    const pruned = store.pruneRuns(runs, 200);
    assert.equal(pruned.length, 200);
    const ids = new Set(pruned.map((r) => r.id));
    assert.ok(ids.has('active-run'), 'running 记录永不被裁');
    assert.ok(ids.has('shared-209'), '同路径最新 1 条 retained 受保护');
    assert.ok(ids.has('solo-1') && ids.has('solo-2'), '独立物理路径 retained 受保护');
    assert.equal(ids.has('shared-0'), false, '同路径最旧已归档应被优先淘汰');

    // 5. DTO 剥离内部字段（managedWorktree* / pid）与 includePrompt: false
    const dtoFull = store.toTaskDto({
      ...createdBypass,
      id: 'tid',
      enabled: false,
      managedWorktreePath: '/secret/wt',
      managedWorktreeBranch: 'gui/auto-x',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }, { includePrompt: true });
    assert.equal(Object.hasOwn(dtoFull, 'managedWorktreePath'), false);
    assert.equal(Object.hasOwn(dtoFull, 'managedWorktreeBranch'), false);
    const dtoSlim = store.toTaskDto({
      ...createdBypass,
      id: 'tid',
      prompt: 'A'.repeat(2000),
      enabled: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }, { includePrompt: false });
    assert.equal(Object.hasOwn(dtoSlim, 'prompt'), false);
    assert.equal(dtoSlim.promptPreview.length, 120);

    const runDto = store.toRunDto({
      id: 'r1', taskId: 't1', taskName: 'n', cwd: WORK_DIR, effectiveCwd: WORK_DIR,
      trigger: 'manual', status: 'running', phase: 'executing', sessionMode: 'new',
      executionEnv: 'local', permissionMode: 'default', startedAt: '2026-01-01T00:00:00.000Z',
      read: true, archived: false, pid: 'sdk-999',
    });
    assert.equal(Object.hasOwn(runDto, 'pid'), false);

    // 6. 损坏文件备份与 0600 自愈
    fs.mkdirSync(path.dirname(store.tasksFilePath()), { recursive: true });
    fs.writeFileSync(store.tasksFilePath(), '{corrupt-payload', { mode: 0o600 });
    const bootCorrupt = await store.loadPersistedForBoot();
    assert.equal(bootCorrupt.tasksRecovered, true);
    assert.deepEqual(bootCorrupt.tasksState.tasks, []);
    const dirFiles = fs.readdirSync(path.dirname(store.tasksFilePath()));
    assert.ok(dirFiles.some((f) => f.startsWith('automations.json.corrupt-')));
    assert.equal(fs.statSync(store.tasksFilePath()).mode & 0o777, 0o600);
  } finally {
    process.env.HOME = prevHome;
    process.env.USERPROFILE = prevHome;
  }
});

// ── PKG-4 (E3): headless 隔离、xsession 隔离、fail-closed、3s 硬收敛、补停、先脱敏后截断 ─
test('PKG-4 (E3): headless/xsession 隔离、fail-closed、onTurnStart 补停、3s 硬收敛、先脱敏后截断与防复活', async () => {
  await pretrustInProcess([WORK_DIR]);
  fs.writeFileSync(path.join(HOME_DIR, '.claude-gui', 'prefs.json'), JSON.stringify({ xsEnabled: true }));
  xs.installXsessionRuntime();
  xs.syncXsRuntimeHooks(true);
  runner.installAutomationsRuntime();

  // 先全量脱敏再截断 400 字（第 395 字符附近放 sk- 与 URL 凭据）
  const rawLeak = `${'A'.repeat(390)} sk-SECRET11111111111111111111 https://admin:SuperSecretPass99@example.com/api Bearer SECRET222222222222`;
  const redacted = chat.summarizeTurnError(rawLeak, 400);
  assert.ok(redacted && redacted.length <= 400, `长度应 <= 400，实际 ${redacted?.length}`);
  assert.equal(redacted.includes('SECRET11111111111111111111'), false);
  assert.equal(redacted.includes('SuperSecretPass99'), false);
  assert.equal(redacted.includes('SECRET222222222222'), false);
  assert.ok(redacted.includes('***'));

  // 1. headless 9 次受限调用（含 Write / 危险 Bash / AskUserQuestion / ExitPlanMode）+ xsEnabled=true
  const task = {
    id: crypto.randomUUID(),
    name: 'E3-Unit',
    prompt: 'check',
    cwd: WORK_DIR,
    scheduleType: 'cron',
    cronExpr: '0 9 * * *',
    runAt: null,
    timezone: 'UTC',
    missedPolicy: 'catch_up_once',
    graceWindowMinutes: 1440,
    model: 'r300-unit-model',
    permissionMode: 'default',
    timeoutMinutes: 15,
    sessionMode: 'new',
    executionEnv: 'local',
    worktreeBaseRef: null,
    enabled: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const makeRun = (t) => ({
    id: crypto.randomUUID(),
    taskId: t.id,
    taskName: t.name,
    cwd: WORK_DIR,
    effectiveCwd: WORK_DIR,
    projectHash: null,
    trigger: 'manual',
    scheduledFor: null,
    status: 'running',
    phase: 'executing',
    sessionId: null,
    sessionMode: 'new',
    sessionFallback: null,
    executionEnv: 'local',
    permissionMode: t.permissionMode,
    model: t.model,
    worktree: null,
    headlessDenyCount: 0,
    summary: null,
    errorCode: null,
    error: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    durationMs: null,
    read: true,
    archived: false,
  });
  await store.mutateTasksState((s) => { s.tasks.push(task); });
  const run1 = makeRun(task);
  await store.mutateRunsState((s) => { s.runs.push(run1); });

  const msgs = [];
  sdkCtl.reply = async () => {
    const opts = sdkCalls[sdkCalls.length - 1].options;
    assert.equal(Boolean(opts.mcpServers?.['ccgui-sessions']), false, 'headless 不得注入 ccgui-sessions');
    const calls9 = [
      ['Write', { file_path: path.join(WORK_DIR, 'x.txt'), content: '1' }],
      ['Bash', { command: 'rm -rf /tmp/never' }],
      ['AskUserQuestion', { questions: [{ question: 'ok?' }] }],
      ['ExitPlanMode', {}],
      ['Write', { file_path: path.join(WORK_DIR, 'y.txt'), content: '2' }],
      ['Write', { file_path: path.join(WORK_DIR, 'z.txt'), content: '3' }],
      ['ExitPlanMode', {}],
      ['Write', { file_path: path.join(WORK_DIR, 'w.txt'), content: '4' }],
      ['Write', { file_path: path.join(WORK_DIR, 'v.txt'), content: '5' }],
    ];
    for (const [tool, input] of calls9) {
      const r = await opts.canUseTool(tool, input, { toolUseID: crypto.randomUUID() });
      assert.equal(r.behavior, 'deny');
      msgs.push(r.message);
      assert.equal(perms.pendingUserCardCount(), 0);
    }
    assert.deepEqual(await opts.onElicitation({}, {}), { action: 'cancel' });
    assert.deepEqual(await opts.onUserDialog({ dialogKind: 'refusal_fallback_prompt' }, {}), { behavior: 'cancelled' });
    return 'ok';
  };
  const f1 = await new Promise((r) => runner.executeRun(task, run1, { onSettled: (_a, _b, fin) => r(fin) }));
  assert.equal(f1.status, 'succeeded');
  assert.equal(f1.headlessDenyCount, 9);
  assert.ok(msgs[7].includes('已多次被自动拒绝'));
  assert.equal(fs.existsSync(path.join(HOME_DIR, '.claude-gui', 'xs-profiles.json')), false);

  // 2. fail-closed 403 AUTO_INTERNAL_DENIED
  const bad = await chat.startInternalTurn(
    { prompt: 'spoof', cwd: WORK_DIR, model: 'r300-unit-model', permissionMode: 'default' },
    { kind: 'automation', runId: 'no-such', key: 'bad', headless: true },
  );
  assert.equal(bad.status, 403);
  assert.equal(bad.body.code, 'AUTO_INTERNAL_DENIED');

  // 3. 硬收敛兜底 + deletedTaskIds 防复活 + onTurnStart 补停
  let stopCalls = 0;
  runner._setRunnerDepsForTest({
    hardStopFallbackMs: 80,
    stopInternalTurn: () => { stopCalls += 1; return true; },
    startInternalTurn: async () => new Promise(() => {}), // 永不返回，模拟底层进程卡死
  });
  const ghostTask = { ...task, id: crypto.randomUUID(), name: 'Ghost' };
  const runGhost = makeRun(ghostTask);
  await store.mutateRunsState((s) => { s.runs.push(runGhost); });
  runner.markTaskDeleted(ghostTask.id);
  const ctxGhost = runner.executeRun(ghostTask, runGhost, {});
  await new Promise((r) => setTimeout(r, 20));
  const settledGhost = await runner.requestStop(runGhost.id, 'timeout');
  assert.equal(settledGhost.status, 'timed_out');
  assert.equal(settledGhost.errorCode, 'AUTO_TIMEOUT');
  assert.equal((await store.readTasksState()).tasks.some((t) => t.id === ghostTask.id), false, '已删任务不得被复活');
  runner._setRunnerDepsForTest(null);
  assert.equal(stopCalls, 0); // startInternalTurn 尚未回填 pid，由 hardStopFallbackMs 硬收敛

  xs.syncXsRuntimeHooks(false);
});

// ── PKG-5: Scheduler 单飞防双发、零启用毁定时、停机早退、宽限窗 & DELETE body 200 ─
test('PKG-5: Scheduler 单飞防双发、零启用毁定时、停机早退、超宽限窗不补跑、DELETE JSON body 200', async () => {
  scheduler._resetSchedulerStateForTest();
  let fakeNow = Date.parse('2026-12-23T10:00:00.000Z');
  const launched = [];
  scheduler._setSchedulerDepsForTest({
    now: () => fakeNow,
    executeRun: (taskSnap, runSnap, { onSettled }) => {
      launched.push({ taskId: taskSnap.id, runId: runSnap.id, trigger: runSnap.trigger });
      // 立即模拟收敛
      setTimeout(async () => {
        await store.mutateRunsState((s) => {
          const hit = s.runs.find((r) => r.id === runSnap.id);
          if (hit) {
            hit.status = 'succeeded';
            hit.phase = 'done';
            hit.read = false;
            hit.finishedAt = new Date(fakeNow).toISOString();
            hit.durationMs = 1;
          }
        });
        onSettled?.(runSnap.id, taskSnap.id);
      }, 5);
    },
  });

  // 1. 构造 1 条到期 once 任务 + 1 条超 24h 宽限窗任务 + 1 条 skip 任务
  const onceTask = {
    id: crypto.randomUUID(), name: 'once-single', prompt: 'p', cwd: WORK_DIR,
    scheduleType: 'once', cronExpr: null, runAt: '2026-12-23T09:59:50.000Z',
    timezone: 'UTC', missedPolicy: 'catch_up_once', graceWindowMinutes: 1440,
    model: null, permissionMode: 'default', timeoutMinutes: 15, sessionMode: 'new',
    executionEnv: 'local', worktreeBaseRef: null, enabled: true,
    nextRunAt: '2026-12-23T09:59:50.000Z',
    lastRunAt: null, lastRunId: null, lastRunStatus: null, lastSessionId: null,
    managedWorktreePath: null, managedWorktreeBranch: null,
    lastMissedSkippedAt: null, lastOverlapSkippedAt: null,
    createdAt: '2026-12-23T00:00:00.000Z', updatedAt: '2026-12-23T00:00:00.000Z',
  };
  const staleTask = {
    ...onceTask, id: crypto.randomUUID(), name: 'stale-30h',
    scheduleType: 'cron', cronExpr: '0 * * * *', runAt: null,
    nextRunAt: new Date(fakeNow - 30 * 3600_000).toISOString(),
  };
  const skipTask = {
    ...onceTask, id: crypto.randomUUID(), name: 'skip-2h',
    scheduleType: 'cron', cronExpr: '0 * * * *', runAt: null,
    missedPolicy: 'skip',
    nextRunAt: new Date(fakeNow - 2 * 3600_000).toISOString(),
  };
  await store.mutateTasksState((s) => { s.tasks = [onceTask, staleTask, skipTask]; });

  // 并发触发 5 次 requestReconcile → 单飞锁保证 once 严格只触发 1 次，stale/skip 0 次
  await Promise.all([
    scheduler.requestReconcile(),
    scheduler.requestReconcile(),
    scheduler.requestReconcile(),
    scheduler.requestReconcile(),
    scheduler.requestReconcile(),
  ]);
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(launched.length, 1, `应只触发 1 次 once，实际 ${launched.length}`);
  assert.equal(launched[0].taskId, onceTask.id);
  const tAfter = (await store.readTasksState()).tasks;
  const onceAfter = tAfter.find((t) => t.id === onceTask.id);
  const staleAfter = tAfter.find((t) => t.id === staleTask.id);
  const skipAfter = tAfter.find((t) => t.id === skipTask.id);
  assert.equal(onceAfter.enabled, false);
  assert.equal(onceAfter.nextRunAt, null);
  assert.ok(staleAfter.lastMissedSkippedAt, '超 24h 宽限窗应记 lastMissedSkippedAt');
  assert.ok(skipAfter.lastMissedSkippedAt, 'skip 策略应记 lastMissedSkippedAt');

  // 禁用所有任务 → 立即销毁全部定时器
  await store.mutateTasksState((s) => { for (const t of s.tasks) { t.enabled = false; t.nextRunAt = null; } });
  await scheduler.syncSchedulerTimers();
  const timers = scheduler._getSchedulerTimersForTest();
  assert.equal(timers.hasMainTimer, false);
  assert.equal(timers.hasDriftTimer, false);

  // 停机后绝不重挂定时器
  scheduler.stopAutomationsScheduler();
  await scheduler.syncSchedulerTimers();
  assert.equal(scheduler._getSchedulerTimersForTest().hasMainTimer, false);
  scheduler._resetSchedulerStateForTest();

  // 2. 验证 DELETE /api/automations/runs/:runId/worktree 接收标准 JSON body { force: true } 返回 200
  const wtRepo = path.join(HOME_DIR, 'pkg5-wt-repo');
  initGitRepo(wtRepo);
  await pretrustInProcess([wtRepo]);
  const created = await wtOps.createManagedWorktree({ cwd: wtRepo, name: 'auto-pkg5-body', requireHead: true });
  fs.writeFileSync(path.join(created.path, 'c.txt'), 'dirty\n');
  const runWtId = crypto.randomUUID();
  await store.mutateRunsState((s) => {
    s.runs.unshift({
      id: runWtId, taskId: 'pkg5-t', taskName: 'pkg5', cwd: wtRepo, effectiveCwd: created.path,
      trigger: 'manual', status: 'succeeded', phase: 'done', sessionMode: 'new', executionEnv: 'worktree',
      permissionMode: 'default', worktree: { path: created.path, branch: created.branch, baseHead: created.baseHead, status: 'retained', dirtyFileCount: 1, aheadCommitCount: 0 },
      startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), durationMs: 5, read: false, archived: false,
    });
  });
  const app = express();
  app.use(express.json());
  app.use('/api', autoRoutes);
  app.use('/api', automationsBodyErrorHandler);
  const httpSrv = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try {
    const port = httpSrv.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/api/automations/runs/${runWtId}/worktree`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ force: true }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.run.worktree.status, 'cleaned');
    assert.equal(fs.existsSync(created.path), false);
  } finally {
    httpSrv.close();
  }
});

test('PKG-4/5: Worktree 单任务 5 上限、reuse+worktree 复用不误拦、外部删树重建 worktree_recreated 与建树失败不降级', async () => {
  const wtRepo = path.join(HOME_DIR, 't16-parity-repo');
  initGitRepo(wtRepo);
  execFileSync('git', ['-C', wtRepo, 'checkout', '-b', 'ephemeral-base']);
  fs.writeFileSync(path.join(wtRepo, 'b.txt'), 'b\n');
  execFileSync('git', ['-C', wtRepo, 'add', 'b.txt']);
  execFileSync('git', ['-C', wtRepo, 'commit', '-m', 'ephemeral']);
  execFileSync('git', ['-C', wtRepo, 'checkout', 'main']);
  await pretrustInProcess([wtRepo]);

  // 1. 后台建树失败（baseRef 被删）→ 落 failed AUTO_WORKTREE_CREATE_FAILED，不降级 local
  const callsBefore = sdkCalls.length;
  const failTask = {
    id: crypto.randomUUID(), name: 'wt-fail-no-fallback', prompt: 'p', cwd: wtRepo,
    scheduleType: 'cron', cronExpr: '0 * * * *', runAt: null, timezone: 'UTC',
    missedPolicy: 'catch_up_once', graceWindowMinutes: 1440, model: 'r300-unit-model',
    permissionMode: 'default', timeoutMinutes: 15, sessionMode: 'new',
    executionEnv: 'worktree', worktreeBaseRef: 'ephemeral-base', enabled: false,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  execFileSync('git', ['-C', wtRepo, 'branch', '-D', 'ephemeral-base']);
  const failRun = {
    id: crypto.randomUUID(), taskId: failTask.id, taskName: failTask.name, cwd: wtRepo, effectiveCwd: wtRepo,
    trigger: 'catch_up', status: 'running', phase: 'executing', sessionMode: 'new', executionEnv: 'worktree',
    permissionMode: 'default', model: 'r300-unit-model', worktree: null, headlessDenyCount: 0,
    startedAt: new Date().toISOString(), finishedAt: null, durationMs: null, read: true, archived: false,
  };
  await store.mutateTasksState((s) => { s.tasks.push(failTask); });
  await store.mutateRunsState((s) => { s.runs.push(failRun); });
  const failDone = await new Promise((r) => runner.executeRun(failTask, failRun, { onSettled: (_a, _b, fin) => r(fin) }));
  assert.equal(failDone.status, 'failed');
  assert.equal(failDone.errorCode, 'AUTO_WORKTREE_CREATE_FAILED');
  assert.equal(sdkCalls.length, callsBefore, '建树失败绝不得降级 local 启动会话');

  // 2. reuse + worktree 首次建树 → 写脏文件保留 → 复用不触发新建 → 外部删树后重建记 worktree_recreated
  sdkCtl.reply = () => {
    const rec = sdkCalls[sdkCalls.length - 1];
    fs.writeFileSync(path.join(rec.options.cwd, 'reuse-dirty.txt'), 'd\n');
    return 'ok';
  };
  const reuseTask = {
    ...failTask,
    id: crypto.randomUUID(),
    name: 'wt-reuse-parity',
    sessionMode: 'reuse',
    worktreeBaseRef: null,
    managedWorktreePath: null,
    managedWorktreeBranch: null,
    lastSessionId: null,
  };
  await store.mutateTasksState((s) => { s.tasks.push(reuseTask); });
  const runA = { ...failRun, id: crypto.randomUUID(), taskId: reuseTask.id, taskName: reuseTask.name, sessionMode: 'reuse' };
  await store.mutateRunsState((s) => { s.runs.push(runA); });
  const doneA = await new Promise((r) => runner.executeRun(reuseTask, runA, { onSettled: (_a, _b, fin) => r(fin) }));
  assert.equal(doneA.status, 'succeeded');
  assert.equal(doneA.worktree?.status, 'retained');
  const wtPath = doneA.worktree.path;

  // 外部删掉该工作树并 prune
  fs.rmSync(wtPath, { recursive: true, force: true });
  execFileSync('git', ['-C', wtRepo, 'worktree', 'prune']);
  const refreshedTask = (await store.readTasksState()).tasks.find((t) => t.id === reuseTask.id);
  assert.equal(refreshedTask.managedWorktreePath, wtPath);

  const runB = { ...failRun, id: crypto.randomUUID(), taskId: reuseTask.id, taskName: reuseTask.name, sessionMode: 'reuse' };
  await store.mutateRunsState((s) => { s.runs.push(runB); });
  const doneB = await new Promise((r) => runner.executeRun(refreshedTask, runB, { onSettled: (_a, _b, fin) => r(fin) }));
  assert.equal(doneB.status, 'succeeded');
  assert.equal(doneB.sessionFallback, 'worktree_recreated');
  assert.notEqual(doneB.sessionId, doneA.sessionId);
  assert.equal(fs.existsSync(doneB.worktree.path), true);

  // 3. 单任务 5 个 retained 同步前置拦截（POST /:id/run 返 409 AUTO_WORKTREE_LIMIT_REACHED）
  const limitTask = {
    ...failTask,
    id: crypto.randomUUID(),
    name: 'wt-limit-5',
    sessionMode: 'new',
    worktreeBaseRef: null,
  };
  await store.mutateTasksState((s) => { s.tasks.push(limitTask); });
  await store.mutateRunsState((s) => {
    for (let i = 0; i < 5; i += 1) {
      s.runs.unshift({
        ...failRun,
        id: crypto.randomUUID(),
        taskId: limitTask.id,
        status: 'succeeded',
        phase: 'done',
        finishedAt: new Date().toISOString(),
        durationMs: 1,
        worktree: { path: path.join(HOME_DIR, `fake-wt-${i}`), branch: `gui/auto-${i}`, baseHead: null, status: 'retained', dirtyFileCount: 1, aheadCommitCount: 0 },
      });
    }
  });
  const app = express();
  app.use(express.json());
  app.use('/api', autoRoutes);
  const httpSrv = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try {
    const port = httpSrv.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/api/automations/${limitTask.id}/run`, { method: 'POST' });
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.equal(body.code, 'AUTO_WORKTREE_LIMIT_REACHED');
  } finally {
    httpSrv.close();
  }
});

test('8. settleRun 时序回归：先回写 tasks.json 再写 runs.json 终态并同步释放单任务锁', async () => {
  scheduler._resetSchedulerStateForTest();
  runner._resetRunnerStateForTest();
  runner.installAutomationsRuntime();
  scheduler._setSchedulerDepsForTest(null);

  const raceTask = {
    id: crypto.randomUUID(),
    name: 'SettleRaceGuard',
    prompt: 'race check',
    cwd: WORK_DIR,
    executionEnv: 'local',
    worktreeBaseRef: null,
    scheduleType: 'manual',
    cronExpr: null,
    timezone: 'UTC',
    nextRunAt: null,
    permissionMode: 'default',
    model: 'r300-unit-model',
    sessionMode: 'reuse',
    lastSessionId: null,
    managedWorktreePath: null,
    managedWorktreeBranch: null,
    timeoutMinutes: 5,
    enabled: false,
    lastRunAt: null,
    lastRunId: null,
    lastRunStatus: null,
    lastOverlapSkippedAt: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  await store.mutateTasksState((s) => { s.tasks.push(raceTask); });

  const order = [];
  let tasksCompletedBeforeTerminalRun = null;

  runner._setRunnerDepsForTest({
    mutateTasksState: async (fn) => {
      order.push('tasks:start');
      await new Promise((r) => setTimeout(r, 80));
      const res = await store.mutateTasksState(fn);
      order.push('tasks:done');
      return res;
    },
    mutateRunsState: async (fn) => {
      const taskAlreadyWritten = order.includes('tasks:done');
      const res = await store.mutateRunsState(fn);
      if (res && res.status && res.status !== 'running') {
        order.push('runs:terminal:done');
        tasksCompletedBeforeTerminalRun = taskAlreadyWritten;
      }
      return res;
    },
  });

  sdkCtl.reply = async () => 'race ok';

  try {
    const { run } = await scheduler.submitRun(raceTask, { trigger: 'manual' });
    assert.equal(scheduler.isTaskRunning(raceTask.id), true);

    // 模拟外部高频率轮询 runs.json，捕获首次观测到终态的瞬间
    let firstObservedTerminal = null;
    let runningAtFirstTerminal = null;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const state = await store.readRunsState();
      const found = state.runs.find((r) => r.id === run.id);
      if (found && found.status !== 'running') {
        firstObservedTerminal = found;
        runningAtFirstTerminal = scheduler.isTaskRunning(raceTask.id);
        break;
      }
      await new Promise((r) => setTimeout(r, 2));
    }

    assert.ok(firstObservedTerminal, '应观测到终态 Run');
    assert.equal(firstObservedTerminal.status, 'succeeded');
    assert.equal(
      runningAtFirstTerminal,
      false,
      '外部首次读到终态 Run 时 isTaskRunning(taskId) 必须已为 false，不得误报 AUTO_TASK_RUNNING',
    );
    assert.equal(
      tasksCompletedBeforeTerminalRun,
      true,
      '终态写入 runs.json 前必须已完成 tasks.json 回写',
    );
    const tDoneIdx = order.indexOf('tasks:done');
    const rDoneIdx = order.indexOf('runs:terminal:done');
    assert.ok(tDoneIdx !== -1 && rDoneIdx !== -1 && tDoneIdx < rDoneIdx, `预期 tasks:done 早于 runs:terminal:done，实际=${JSON.stringify(order)}`);

    const latestTask = (await store.readTasksState()).tasks.find((t) => t.id === raceTask.id);
    assert.equal(latestTask.lastRunId, run.id);
    assert.equal(latestTask.lastRunStatus, 'succeeded');
    assert.ok(latestTask.lastSessionId && latestTask.lastSessionId === firstObservedTerminal.sessionId);
  } finally {
    sdkCtl.reply = null;
    runner._setRunnerDepsForTest(null);
    scheduler._resetSchedulerStateForTest();
    runner._resetRunnerStateForTest();
  }
});

test('9. 安全致命 F1 & 重要 #1: 重名绝不删旧目录、listWorktrees 失败不吞错、inspectWorktreeChanges 不吞错', async () => {
  const repo = path.join(HOME_DIR, 'f1-repo');
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'README.md'), 'init\n');
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });
  await pretrustInProcess(repo);

  // 1. 重名建树直接 409，绝不删除已存在目录及其内容
  const created = await wtOps.createManagedWorktree({ cwd: repo, root: repo, name: 'auto-f1dup', requireHead: true });
  const sentinel = path.join(created.path, 'keep-me.txt');
  fs.writeFileSync(sentinel, 'do-not-delete');

  await assert.rejects(
    () => wtOps.createManagedWorktree({ cwd: repo, root: repo, name: 'auto-f1dup', requireHead: true }),
    (err) => err?.status === 409 && err?.code === 'AUTO_WORKTREE_ALREADY_EXISTS',
  );
  assert.equal(fs.existsSync(sentinel), true, '重名建树失败绝不能删除已存在目录');
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'do-not-delete');

  // 2. reuse + existsOnDisk=true 但 listWorktrees 抛错：直接终止失败，绝不触发重建
  runner._resetRunnerStateForTest();
  runner.installAutomationsRuntime();
  let createCalled = 0;
  runner._setRunnerDepsForTest({
    listWorktrees: async () => { throw new Error('simulated git worktree list failure'); },
    createManagedWorktree: async () => { createCalled += 1; throw new Error('must not recreate'); },
  });
  const f1Task = {
    id: crypto.randomUUID(),
    name: 'F1ListFail',
    prompt: 'check',
    cwd: repo,
    executionEnv: 'worktree',
    worktreeBaseRef: null,
    scheduleType: 'manual',
    cronExpr: null,
    timezone: 'UTC',
    nextRunAt: null,
    permissionMode: 'default',
    model: 'r300-unit-model',
    sessionMode: 'reuse',
    lastSessionId: null,
    managedWorktreePath: created.path,
    managedWorktreeBranch: created.branch,
    timeoutMinutes: 5,
    enabled: false,
    lastRunAt: null,
    lastRunId: null,
    lastRunStatus: null,
    lastOverlapSkippedAt: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const f1Run = {
    id: crypto.randomUUID(),
    taskId: f1Task.id,
    taskName: f1Task.name,
    cwd: repo,
    effectiveCwd: repo,
    projectHash: null,
    trigger: 'manual',
    scheduledFor: null,
    status: 'running',
    phase: 'executing',
    sessionId: null,
    sessionMode: 'reuse',
    sessionFallback: null,
    executionEnv: 'worktree',
    permissionMode: 'default',
    model: 'r300-unit-model',
    worktree: null,
    headlessDenyCount: 0,
    summary: null,
    errorCode: null,
    error: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    durationMs: null,
    read: true,
    archived: false,
  };
  await store.mutateTasksState((s) => { s.tasks.push(f1Task); });
  await store.mutateRunsState((s) => { s.runs.push(f1Run); });
  try {
    const fin = await new Promise((r) => runner.executeRun(f1Task, f1Run, { onSettled: (_a, _b, dto) => r(dto) }));
    assert.equal(fin.status, 'failed');
    assert.equal(fin.errorCode, 'AUTO_WORKTREE_CREATE_FAILED');
    assert.equal(createCalled, 0, 'listWorktrees 抛错不得吞错触发 createManagedWorktree 重建');
  } finally {
    runner._setRunnerDepsForTest(null);
  }

  // 3. inspectWorktreeChanges 不静默吞 rev-list 异常（不存在的 baseHead SHA 须上抛，不能误报 ahead=0）
  await assert.rejects(
    () => wtOps.inspectWorktreeChanges(repo, created.path, 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'),
    /./,
  );
});

test('10. 安全致命 F2: computer-use 会话钩子与授权钩子彻底隔离 headless 自动化回合', async () => {
  const cuSession = await import('../../server/computer-use/cu-session.js');
  const cuAccessRoute = await import('../../server/routes/computer-use-access.js');
  const cuAccessSvcMod = await import('../../server/computer-use/cu-access.js');

  let ensureRuntimeCalls = 0;
  const fakeManager = {
    async ensureRuntime() {
      ensureRuntimeCalls += 1;
      return { socket: '/tmp/fake-cu.sock' };
    },
    getSocket() { return '/tmp/fake-cu.sock'; },
    registerClient() {},
    unregisterClient() {},
    clientCount() { return 0; },
    async stopAll() { return { stopped: 0 }; },
  };
  const cuHandle = cuSession.installComputerUseSession({
    manager: fakeManager,
    driver: { path: '/usr/bin/true' },
    readState: () => ({ enabled: true, thirdPartyLoad: true }),
    readGrants: () => ({ version: 2, grants: [] }),
  });
  cuAccessRoute.installComputerUseAccess();

  const cuSvc = cuAccessSvcMod.getCuAccessService();
  const origHandleTurnStopped = cuSvc.handleTurnStopped.bind(cuSvc);
  let turnStoppedCalls = 0;
  cuSvc.handleTurnStopped = (...args) => {
    turnStoppedCalls += 1;
    return origHandleTurnStopped(...args);
  };

  runner._resetRunnerStateForTest();
  runner.installAutomationsRuntime();
  const f2Task = {
    id: crypto.randomUUID(),
    name: 'F2HeadlessIsolation',
    prompt: 'no cu',
    cwd: WORK_DIR,
    executionEnv: 'local',
    worktreeBaseRef: null,
    scheduleType: 'manual',
    cronExpr: null,
    timezone: 'UTC',
    nextRunAt: null,
    permissionMode: 'default',
    model: 'r300-unit-model',
    sessionMode: 'new',
    lastSessionId: null,
    managedWorktreePath: null,
    managedWorktreeBranch: null,
    timeoutMinutes: 5,
    enabled: false,
    lastRunAt: null,
    lastRunId: null,
    lastRunStatus: null,
    lastOverlapSkippedAt: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const f2Run = {
    id: crypto.randomUUID(),
    taskId: f2Task.id,
    taskName: f2Task.name,
    cwd: WORK_DIR,
    effectiveCwd: WORK_DIR,
    projectHash: null,
    trigger: 'manual',
    scheduledFor: null,
    status: 'running',
    phase: 'executing',
    sessionId: null,
    sessionMode: 'new',
    sessionFallback: null,
    executionEnv: 'local',
    permissionMode: 'default',
    model: 'r300-unit-model',
    worktree: null,
    headlessDenyCount: 0,
    summary: null,
    errorCode: null,
    error: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    durationMs: null,
    read: true,
    archived: false,
  };
  await store.mutateTasksState((s) => { s.tasks.push(f2Task); });
  await store.mutateRunsState((s) => { s.runs.push(f2Run); });

  let observedMcpKeys = [];
  sdkCtl.reply = async () => {
    const opts = sdkCalls[sdkCalls.length - 1].options;
    observedMcpKeys = Object.keys(opts.mcpServers || {});
    return 'isolated';
  };

  try {
    const fin = await new Promise((r) => runner.executeRun(f2Task, f2Run, { onSettled: (_a, _b, dto) => r(dto) }));
    assert.equal(fin.status, 'succeeded');
    assert.equal(ensureRuntimeCalls, 0, 'headless 回合绝不得触发 cu-session ensureRuntime');
    assert.equal(observedMcpKeys.includes(cuSession.MCP_SERVER_NAME), false, 'headless 不得注入 computer-use MCP');
    assert.equal(observedMcpKeys.includes(cuSession.ACCESS_MCP_SERVER_NAME), false, 'headless 不得注入 computer-use access MCP');
    assert.equal(turnStoppedCalls, 0, '自动化回合不得触发 cu-access handleTurnStopped');
  } finally {
    sdkCtl.reply = null;
    cuSvc.handleTurnStopped = origHandleTurnStopped;
    cuHandle.uninstall();
    runner._resetRunnerStateForTest();
  }
});

test('11. 安全重要 I1 & I2: 拒删非受管工作树/非 gui/auto- 分支，500 响应剥离 cause 与绝对路径', async () => {
  // I2-a: AutomationError 剥离 extra.cause 到 Error.cause
  const rawCause = Object.assign(new Error('EACCES: /private/secret/automations.json'), { path: '/private/secret/automations.json' });
  const aErr = new store.AutomationError(500, 'AUTO_STORAGE_FAILED', '保存自动化数据失败，请重试', {
    cause: rawCause,
    internalPath: '/private/secret/automations.json',
  });
  assert.equal(aErr.cause, rawCause);
  assert.equal(Object.hasOwn(aErr.extra, 'cause'), false);

  // I1: 构造真实仓库 + 用户非受管 worktree（非 auto-* 且分支为 feature/user-branch）
  const repo = path.join(HOME_DIR, 'i1-repo');
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'a.txt'), 'hi\n');
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });
  await pretrustInProcess(repo);

  const userWt = path.join(HOME_DIR, 'i1-repo-worktrees', 'manual-user-wt');
  fs.mkdirSync(path.dirname(userWt), { recursive: true });
  execFileSync('git', ['worktree', 'add', '-b', 'feature/user-branch', '--', userWt, 'HEAD'], { cwd: repo });

  // removeManagedWorktree 带 allowedBranchPrefix: 'gui/auto-' 拒绝删除非受管分支
  const autoWt = await wtOps.createManagedWorktree({ cwd: repo, root: repo, name: 'auto-branchguard', requireHead: true });
  execFileSync('git', ['checkout', '-b', 'feature/custom-non-auto'], { cwd: autoWt.path });
  const rmRes = await wtOps.removeManagedWorktree({
    cwd: repo,
    root: repo,
    wtPath: autoWt.path,
    force: true,
    deleteBranch: true,
    allowedBranchPrefix: 'gui/auto-',
  });
  assert.equal(rmRes.branchDeleted, false);
  assert.ok(rmRes.branchError && rmRes.branchError.includes('feature/custom-non-auto'));
  const branchList = execFileSync('git', ['branch', '--list', 'feature/custom-non-auto'], { cwd: repo, encoding: 'utf8' });
  assert.ok(branchList.includes('feature/custom-non-auto'), '非 gui/auto- 分支必须保留');

  // DELETE /api/automations/runs/:id/worktree 对非 auto-*（存在与不存在两种情况）均返 403 AUTO_WORKTREE_UNTRUSTED
  const fakeTaskId = crypto.randomUUID();
  const runExistNonAuto = crypto.randomUUID();
  const runMissingNonAuto = crypto.randomUUID();
  await store.mutateRunsState((s) => {
    s.runs.unshift(
      {
        id: runExistNonAuto,
        taskId: fakeTaskId,
        taskName: 'I1Exist',
        cwd: repo,
        effectiveCwd: userWt,
        projectHash: null,
        trigger: 'manual',
        scheduledFor: null,
        status: 'succeeded',
        phase: 'done',
        sessionId: null,
        sessionMode: 'new',
        sessionFallback: null,
        executionEnv: 'worktree',
        permissionMode: 'default',
        model: null,
        worktree: { path: userWt, branch: 'feature/user-branch', baseHead: null, status: 'retained', dirtyFileCount: 0, aheadCommitCount: 0 },
        headlessDenyCount: 0,
        summary: null,
        errorCode: null,
        error: null,
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: 1,
        read: false,
        archived: false,
      },
      {
        id: runMissingNonAuto,
        taskId: fakeTaskId,
        taskName: 'I1Missing',
        cwd: repo,
        effectiveCwd: path.join(HOME_DIR, 'i1-repo-worktrees', 'manual-deleted'),
        projectHash: null,
        trigger: 'manual',
        scheduledFor: null,
        status: 'succeeded',
        phase: 'done',
        sessionId: null,
        sessionMode: 'new',
        sessionFallback: null,
        executionEnv: 'worktree',
        permissionMode: 'default',
        model: null,
        worktree: { path: path.join(HOME_DIR, 'i1-repo-worktrees', 'manual-deleted'), branch: 'main', baseHead: null, status: 'retained', dirtyFileCount: 0, aheadCommitCount: 0 },
        headlessDenyCount: 0,
        summary: null,
        errorCode: null,
        error: null,
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: 1,
        read: false,
        archived: false,
      },
    );
  });

  const app = express();
  app.use(express.json());
  app.use('/api', autoRoutes);
  const httpSrv = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try {
    const port = httpSrv.address().port;
    const r1 = await fetch(`http://127.0.0.1:${port}/api/automations/runs/${runExistNonAuto}/worktree?force=1`, { method: 'DELETE' });
    assert.equal(r1.status, 403);
    const b1 = await r1.json();
    assert.equal(b1.code, 'AUTO_WORKTREE_UNTRUSTED');
    assert.equal(fs.existsSync(userWt), true, '非受管用户 worktree 目录绝不得被删除');

    const r2 = await fetch(`http://127.0.0.1:${port}/api/automations/runs/${runMissingNonAuto}/worktree?force=1`, { method: 'DELETE' });
    assert.equal(r2.status, 403);
    const b2 = await r2.json();
    assert.equal(b2.code, 'AUTO_WORKTREE_UNTRUSTED');

    // I2-b: 制造写入 500 AUTO_STORAGE_FAILED（将 automations.json 临时换为目录触发 EISDIR），断言响应不含 cause 与路径
    const tasksFile = store.tasksFilePath();
    const bakBuf = fs.existsSync(tasksFile) ? fs.readFileSync(tasksFile) : null;
    try {
      fs.rmSync(tasksFile, { force: true });
      fs.mkdirSync(tasksFile);
      const r500 = await fetch(`http://127.0.0.1:${port}/api/automations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Trigger500',
          prompt: 'hello',
          cwd: WORK_DIR,
          scheduleType: 'cron',
          cronExpr: '0 9 * * *',
          timezone: 'UTC',
        }),
      });
      assert.equal(r500.status, 500);
      const rawText = await r500.text();
      const j500 = JSON.parse(rawText);
      assert.deepEqual(Object.keys(j500).sort(), ['code', 'error', 'ok']);
      assert.equal(j500.code, 'AUTO_STORAGE_FAILED');
      assert.equal(rawText.includes('cause'), false);
      assert.equal(rawText.includes(HOME_DIR), false);
    } finally {
      fs.rmSync(tasksFile, { recursive: true, force: true });
      if (bakBuf !== null) fs.writeFileSync(tasksFile, bakBuf, { mode: 0o600 });
    }
  } finally {
    httpSrv.close();
  }
});

test('12. 代码致命 #1 & #2: 排队防饥饿、launching 取消防复活与 settleRun 收尾期取消等待', async () => {
  scheduler._resetSchedulerStateForTest();
  runner._resetRunnerStateForTest();
  runner.installAutomationsRuntime();
  await store.mutateTasksState((s) => { s.settings.maxConcurrentRuns = 1; });

  const makeLocalTask = (name) => ({
    id: crypto.randomUUID(),
    name,
    prompt: 'sched check',
    cwd: WORK_DIR,
    executionEnv: 'local',
    worktreeBaseRef: null,
    scheduleType: 'manual',
    cronExpr: null,
    timezone: 'UTC',
    nextRunAt: null,
    permissionMode: 'default',
    model: 'r300-unit-model',
    sessionMode: 'new',
    lastSessionId: null,
    managedWorktreePath: null,
    managedWorktreeBranch: null,
    timeoutMinutes: 5,
    enabled: false,
    lastRunAt: null,
    lastRunId: null,
    lastRunStatus: null,
    lastOverlapSkippedAt: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  // 1. 致命 #1: 任务 A 占满 1 槽位；提交任务 B 时在 hasSlot=false 已锁定且仍在 launchingRuns 的瞬间释放 A 槽位，
  //    断言 B 入队后立刻被 drainQueue 拉起执行，绝不永久停在 queued 饥饿
  const taskA = makeLocalTask('StarveA');
  const taskB = makeLocalTask('StarveB');
  await store.mutateTasksState((s) => { s.tasks.push(taskA, taskB); });

  const executedIds = [];
  let releaseA = null;
  let resolveBExecuted = null;
  const bExecutedPromise = new Promise((r) => { resolveBExecuted = r; });
  let releasedDuringBLaunch = false;
  scheduler._setSchedulerDepsForTest({
    executeRun: (t, r, { onSettled }) => {
      executedIds.push(t.id);
      if (t.id === taskA.id) {
        releaseA = () => onSettled(r.id, t.id, { ...r, status: 'succeeded', phase: 'done' });
      } else if (t.id === taskB.id) {
        onSettled(r.id, t.id, { ...r, status: 'succeeded', phase: 'done' });
        resolveBExecuted();
      }
    },
    broadcast: (evt) => {
      if (!releasedDuringBLaunch && evt?.type === 'automation:run-updated' && evt.run?.taskId === taskB.id && evt.run?.phase === 'queued') {
        releasedDuringBLaunch = true;
        // 此时 submitRun(taskB) 已锁定 hasSlot=false 且仍在 launchingRuns 中尚未 fifoQueue.push
        releaseA();
      }
    },
  });

  try {
    const subA = await scheduler.submitRun(taskA, { trigger: 'manual' });
    assert.equal(subA.queued, false);
    assert.ok(releaseA);

    const subB = await scheduler.submitRun(taskB, { trigger: 'manual' });
    assert.equal(releasedDuringBLaunch, true, '应在 taskB launching 窗口内释放 A');
    assert.equal(subB.queued, true);

    await Promise.race([
      bExecutedPromise,
      new Promise((_, rej) => setTimeout(() => rej(new Error('taskB 排队饥饿未拉起')), 2000)),
    ]);
    assert.deepEqual(executedIds, [taskA.id, taskB.id]);
    assert.equal(scheduler.isTaskRunning(taskB.id), false);

    // 2. 致命 #1: submitRun 占位期间 cancelRun 精准命中 launchingRuns，绝不启动 executeRun 复活
    const taskC = makeLocalTask('CancelDuringLaunch');
    await store.mutateTasksState((s) => { s.tasks.push(taskC); });
    let cExecCount = 0;
    let cancelCPromise = null;
    scheduler._setSchedulerDepsForTest({
      executeRun: (t, r, { onSettled }) => {
        if (t.id === taskC.id) cExecCount += 1;
        onSettled(r.id, t.id, { ...r, status: 'succeeded', phase: 'done' });
      },
      broadcast: (evt) => {
        if (!cancelCPromise && evt?.type === 'automation:run-updated' && evt.run?.taskId === taskC.id && evt.run?.status === 'running') {
          // 此时 taskC 仍在 launchingRuns 中，尚未移交 executeRun
          assert.equal(scheduler.getRunningRunIdForTask(taskC.id), evt.run.id);
          cancelCPromise = scheduler.cancelRun(evt.run.id);
        }
      },
    });
    const subC = await scheduler.submitRun(taskC, { trigger: 'manual' });
    assert.ok(cancelCPromise, '应在 launchingRuns 窗口内触发 cancelRun');
    const cancelRes = await cancelCPromise;
    assert.equal(subC.run.status, 'cancelled');
    assert.equal(cancelRes.run?.status, 'cancelled');
    assert.equal(cExecCount, 0, 'launching 期被取消的 Run 绝不得再调用 executeRun 复活');
    assert.equal(scheduler.isTaskRunning(taskC.id), false);
  } finally {
    scheduler._setSchedulerDepsForTest(null);
  }

  // 3. 致命 #2: settleRun 收尾期（ctx.settled=true 但尚未落盘完毕）activeRuns 仍在位，cancelRun 应等待停稳而非掉入孤儿分支覆写终态
  scheduler._resetSchedulerStateForTest();
  runner._resetRunnerStateForTest();
  runner.installAutomationsRuntime();
  const taskD = makeLocalTask('SettleWindowCancel');
  await store.mutateTasksState((s) => { s.tasks.push(taskD); });

  let inSettleResolve;
  const inSettlePromise = new Promise((r) => { inSettleResolve = r; });
  runner._setRunnerDepsForTest({
    mutateTasksState: async (fn) => {
      inSettleResolve();
      await new Promise((r) => setTimeout(r, 120));
      return store.mutateTasksState(fn);
    },
  });
  sdkCtl.reply = async () => 'done-before-cancel';
  try {
    const { run } = await scheduler.submitRun(taskD, { trigger: 'manual' });
    await inSettlePromise;
    // 此时 ctx.settled 已为 true，但 settleRun 仍在 120ms 回写中：activeRuns 必仍在位
    assert.equal(scheduler.getRunningRunIdForTask(taskD.id), run.id);
    assert.ok(runner.getActiveRunContext(run.id), 'settleRun 未完成前 activeRuns 必须保留');

    const cancelRes = await scheduler.cancelRun(run.id);
    assert.equal(cancelRes.run?.status, 'succeeded', 'cancelRun 应等待已进入收尾的 settlePromise 完成，不得落入孤儿分支覆写为 cancelled');
    assert.equal(runner.getActiveRunContext(run.id), null, 'settleRun 完成后应从 activeRuns 清理');
    assert.equal(scheduler.isTaskRunning(taskD.id), false);
  } finally {
    sdkCtl.reply = null;
    runner._setRunnerDepsForTest(null);
    scheduler._resetSchedulerStateForTest();
    runner._resetRunnerStateForTest();
  }
});

test('13. 代码致命 #3: 未手动 prune 直接删 reuse 目录且满 5/5 配额时，自动释配额并按最新 HEAD 重建', async () => {
  scheduler._resetSchedulerStateForTest();
  runner._resetRunnerStateForTest();
  runner.installAutomationsRuntime();
  await store.mutateTasksState((s) => { s.settings.maxConcurrentRuns = 2; });

  const repo = path.join(HOME_DIR, 'f3-recreate-repo');
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'v.txt'), 'v1\n');
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-m', 'c1'], { cwd: repo });
  const head1 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  await pretrustInProcess(repo);

  const reuseTask = {
    id: crypto.randomUUID(),
    name: 'ReuseHeadRecreate',
    prompt: 'check head',
    cwd: repo,
    executionEnv: 'worktree',
    worktreeBaseRef: null,
    scheduleType: 'manual',
    cronExpr: null,
    timezone: 'UTC',
    nextRunAt: null,
    permissionMode: 'default',
    model: 'r300-unit-model',
    sessionMode: 'reuse',
    lastSessionId: null,
    managedWorktreePath: null,
    managedWorktreeBranch: null,
    timeoutMinutes: 5,
    enabled: false,
    lastRunAt: null,
    lastRunId: null,
    lastRunStatus: null,
    lastOverlapSkippedAt: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  await store.mutateTasksState((s) => { s.tasks.push(reuseTask); });

  sdkCtl.reply = async () => 'ok';
  const app = express();
  app.use(express.json());
  app.use('/api', autoRoutes);
  const httpSrv = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try {
    const port = httpSrv.address().port;
    const waitTerminal = async (runId) => {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const st = await store.readRunsState();
        const hit = st.runs.find((r) => r.id === runId);
        if (hit && hit.status !== 'running') return hit;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(`timeout waiting run ${runId}`);
    };

    // Run 1 建立 reuse 工作树（停在 head1）
    const r1Res = await fetch(`http://127.0.0.1:${port}/api/automations/${reuseTask.id}/run`, { method: 'POST' });
    assert.equal(r1Res.status, 202);
    const r1Body = await r1Res.json();
    const run1 = await waitTerminal(r1Body.run.id);
    assert.equal(run1.status, 'succeeded');
    assert.equal(run1.worktree?.baseHead, head1);
    const oldWtPath = run1.worktree.path;

    // 推进主仓 HEAD 到 head2
    fs.writeFileSync(path.join(repo, 'v.txt'), 'v2\n');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'c2'], { cwd: repo });
    const head2 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    assert.notEqual(head1, head2);

    // 额外塞 4 条不同路径 retained 使该任务总 retained 恰好达到单任务上限 5/5
    await store.mutateRunsState((s) => {
      for (let i = 0; i < 4; i += 1) {
        s.runs.unshift({
          ...run1,
          id: crypto.randomUUID(),
          worktree: { ...run1.worktree, path: path.join(HOME_DIR, `other-wt-${i}`), branch: `gui/auto-other-${i}`, status: 'retained' },
        });
      }
    });

    // 直接删目录，故意不跑 git worktree prune，也不删 gui/auto-*-reuse 分支
    fs.rmSync(oldWtPath, { recursive: true, force: true });

    // Run 2 通过真实 API 触发：应释放已丢失旧目录配额不被 409 拦，且从最新 head2 重建
    const r2Res = await fetch(`http://127.0.0.1:${port}/api/automations/${reuseTask.id}/run`, { method: 'POST' });
    assert.equal(r2Res.status, 202, `满配额但自身旧 reuse 目录已删时不得误拦 409`);
    const r2Body = await r2Res.json();
    const run2 = await waitTerminal(r2Body.run.id);
    assert.equal(run2.status, 'succeeded');
    assert.equal(run2.sessionFallback, 'worktree_recreated');
    assert.equal(run2.worktree?.baseHead, head2, '重建的 reuse 工作树必须基于最新主仓 HEAD，而非旧分支旧 commit');
    assert.equal(fs.existsSync(run2.worktree.path), true);

    const run1After = (await store.readRunsState()).runs.find((r) => r.id === run1.id);
    assert.equal(run1After.worktree?.status, 'auto_cleaned', '原已丢失目录的历史 retained 应同步置为 auto_cleaned');
  } finally {
    sdkCtl.reply = null;
    httpSrv.close();
    scheduler._resetSchedulerStateForTest();
    runner._resetRunnerStateForTest();
  }
});

test('14. 代码重要-1: reuse+worktree 200+ 裁剪不丢初始 baseHead，基线不可核验严格保守保留', async () => {
  scheduler._resetSchedulerStateForTest();
  runner._resetRunnerStateForTest();
  runner.installAutomationsRuntime();

  const repo = path.join(HOME_DIR, 'r2-imp1-repo');
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'base.txt'), 'v1\n');
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-m', 'base'], { cwd: repo });
  const head1 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  await pretrustInProcess(repo);

  const reuseTask = {
    id: crypto.randomUUID(),
    name: 'ReuseBaseHeadKeep',
    prompt: 'keep baseHead',
    cwd: repo,
    executionEnv: 'worktree',
    worktreeBaseRef: null,
    scheduleType: 'cron',
    cronExpr: '0 9 * * *',
    timezone: 'UTC',
    nextRunAt: null,
    missedPolicy: 'catch_up_once',
    graceWindowMinutes: 1440,
    permissionMode: 'default',
    model: 'r300-unit-model',
    sessionMode: 'reuse',
    lastSessionId: null,
    managedWorktreePath: null,
    managedWorktreeBranch: null,
    managedWorktreeBaseHead: null,
    timeoutMinutes: 5,
    enabled: false,
    lastRunAt: null,
    lastRunId: null,
    lastRunStatus: null,
    lastMissedSkippedAt: null,
    lastOverlapSkippedAt: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  await store.mutateTasksState((s) => { s.tasks.push(reuseTask); });

  sdkCtl.reply = async () => 'ok';
  const app = express();
  app.use(express.json());
  app.use('/api', autoRoutes);
  const httpSrv = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try {
    const port = httpSrv.address().port;
    const waitTerminal = async (runId) => {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const st = await store.readRunsState();
        const hit = st.runs.find((r) => r.id === runId);
        if (hit && hit.status !== 'running') return hit;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(`timeout waiting run ${runId}`);
    };

    // Run 1 建树
    const r1Res = await fetch(`http://127.0.0.1:${port}/api/automations/${reuseTask.id}/run`, { method: 'POST' });
    assert.equal(r1Res.status, 202);
    const r1 = await waitTerminal((await r1Res.json()).run.id);
    assert.equal(r1.status, 'succeeded');
    const wtPath = r1.worktree.path;

    // 校验 tasks.json 持久化了 managedWorktreeBaseHead，且 toTaskDto 白名单剥离该内部字段
    const persistedAfter1 = (await store.readTasksState()).tasks.find((t) => t.id === reuseTask.id);
    assert.equal(persistedAfter1.managedWorktreeBaseHead, head1);
    const dto1 = store.toTaskDto(persistedAfter1, { includePrompt: true });
    assert.equal(Object.hasOwn(dto1, 'managedWorktreeBaseHead'), false);
    assert.equal(Object.hasOwn(dto1, 'managedWorktreePath'), false);

    // 在工作树内产生 1 个领先 commit
    fs.writeFileSync(path.join(wtPath, 'ahead.txt'), 'new commit\n');
    execFileSync('git', ['add', '.'], { cwd: wtPath });
    execFileSync('git', ['commit', '-m', 'wt ahead'], { cwd: wtPath });

    // 模拟 200+ 历史记录裁剪，把 r1 从 runs 中淘汰（保留空历史）
    await store.mutateRunsState((s) => {
      s.runs = s.runs.filter((r) => r.taskId !== reuseTask.id);
    });

    // Run 2 复用工作树：必须沿用任务保存的初始 head1 而非 listedEntry.head，并检出 aheadCommitCount === 1
    const r2Res = await fetch(`http://127.0.0.1:${port}/api/automations/${reuseTask.id}/run`, { method: 'POST' });
    assert.equal(r2Res.status, 202);
    const r2 = await waitTerminal((await r2Res.json()).run.id);
    assert.equal(r2.status, 'succeeded');
    assert.equal(r2.worktree.baseHead, head1);
    assert.equal(r2.worktree.aheadCommitCount, 1);

    // PATCH 切回 local：应凭 aheadCommitCount===1 保守保留工作树，并清空内部指针
    const patchRes = await fetch(`http://127.0.0.1:${port}/api/automations/${reuseTask.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ executionEnv: 'local' }),
    });
    assert.equal(patchRes.status, 200);
    const patchBody = await patchRes.json();
    assert.equal(patchBody.retainedWorktreePath, wtPath);
    assert.equal(fs.existsSync(wtPath), true, '有领先提交的工作树不得被误删');
    const afterPatch = (await store.readTasksState()).tasks.find((t) => t.id === reuseTask.id);
    assert.equal(afterPatch.managedWorktreeBaseHead, null);

    // 基线不可核验时严格保守保留：创建第二个干净工作树，清空 baseHead 与 runs 并使主仓 HEAD 指向无提交孤儿分支，DELETE 任务绝不删目录
    const repo2 = path.join(HOME_DIR, 'r2-imp1-nobase');
    fs.mkdirSync(repo2, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo2 });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo2 });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo2 });
    fs.writeFileSync(path.join(repo2, 'f.txt'), '1\n');
    execFileSync('git', ['add', '.'], { cwd: repo2 });
    execFileSync('git', ['commit', '-m', 'c1'], { cwd: repo2 });
    await pretrustInProcess(repo2);
    const wt2 = await wtOps.createManagedWorktree({ cwd: repo2, root: repo2, name: 'auto-nobase-reuse', requireHead: true });
    // 将主仓切到无提交 orphan 分支使 verifyBaseRef(rootReal, 'HEAD') 失败
    execFileSync('git', ['checkout', '--orphan', 'orphan-empty'], { cwd: repo2 });
    execFileSync('git', ['rm', '-rf', '.'], { cwd: repo2 });

    const noBaseTask = {
      ...reuseTask,
      id: crypto.randomUUID(),
      name: 'NoBaseConservative',
      cwd: repo2,
      managedWorktreePath: wt2.path,
      managedWorktreeBranch: wt2.branch,
      managedWorktreeBaseHead: null,
    };
    await store.mutateTasksState((s) => { s.tasks.push(noBaseTask); });

    const delRes = await fetch(`http://127.0.0.1:${port}/api/automations/${noBaseTask.id}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    const delBody = await delRes.json();
    assert.equal(delBody.retainedWorktreePath, wt2.path, '基线不可核验时必须保守保留，禁止回退 dirtyFiles 自动删目录');
    assert.equal(fs.existsSync(wt2.path), true);
  } finally {
    sdkCtl.reply = null;
    httpSrv.close();
    scheduler._resetSchedulerStateForTest();
    runner._resetRunnerStateForTest();
  }
});

test('15. 代码重要-2: abortAllActiveRunsForShutdown 同步置 settled=true 阻断停机期误落盘 AUTO_CANCELLED_BY_USER', async () => {
  scheduler._resetSchedulerStateForTest();
  runner._resetRunnerStateForTest();
  runner.installAutomationsRuntime();

  const shutTask = {
    id: crypto.randomUUID(),
    name: 'ShutdownNoDirtyWrite',
    prompt: 'wait',
    cwd: WORK_DIR,
    executionEnv: 'local',
    worktreeBaseRef: null,
    scheduleType: 'manual',
    cronExpr: null,
    timezone: 'UTC',
    nextRunAt: null,
    permissionMode: 'default',
    model: 'r300-unit-model',
    sessionMode: 'new',
    lastSessionId: null,
    managedWorktreePath: null,
    managedWorktreeBranch: null,
    managedWorktreeBaseHead: null,
    timeoutMinutes: 5,
    enabled: false,
    lastRunAt: null,
    lastRunId: null,
    lastRunStatus: null,
    lastOverlapSkippedAt: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const shutRun = {
    id: crypto.randomUUID(),
    taskId: shutTask.id,
    taskName: shutTask.name,
    cwd: WORK_DIR,
    effectiveCwd: WORK_DIR,
    projectHash: null,
    trigger: 'manual',
    scheduledFor: null,
    status: 'running',
    phase: 'executing',
    sessionId: null,
    sessionMode: 'new',
    sessionFallback: null,
    executionEnv: 'local',
    permissionMode: 'default',
    model: 'r300-unit-model',
    worktree: null,
    headlessDenyCount: 0,
    summary: null,
    errorCode: null,
    error: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    durationMs: null,
    read: true,
    archived: false,
  };
  await store.mutateTasksState((s) => { s.tasks.push(shutTask); });
  await store.mutateRunsState((s) => { s.runs.push(shutRun); });

  let enteredGate;
  const gateEntered = new Promise((r) => { enteredGate = r; });
  let releaseGate;
  const gateHold = new Promise((r) => { releaseGate = r; });
  runner._setRunnerDepsForTest({
    checkWorkspacePath: async () => {
      enteredGate();
      await gateHold;
      return { ok: true, real: WORK_DIR, lexical: WORK_DIR };
    },
  });

  try {
    const ctx = runner.executeRun(shutTask, shutRun, {});
    await gateEntered;

    // 触发停机同步中止，随后释放 await 让 runPipeline 走到 checkAborted()
    runner.abortAllActiveRunsForShutdown();
    assert.equal(ctx.settled, true);
    releaseGate();
    await new Promise((r) => setTimeout(r, 60));

    const persisted = (await store.readRunsState()).runs.find((r) => r.id === shutRun.id);
    assert.equal(persisted.status, 'running', '停机中止绝不得在退出前把 Run 脏写为 AUTO_CANCELLED_BY_USER');
    assert.equal(persisted.errorCode, null);
  } finally {
    runner._setRunnerDepsForTest(null);
    runner._resetRunnerStateForTest();
  }
});

test('16. 代码重要-3: auto_cleaned 补发 WS 广播 + submitRun 写盘异常释槽后拉起队列', async () => {
  scheduler._resetSchedulerStateForTest();
  runner._resetRunnerStateForTest();
  runner.installAutomationsRuntime();

  // Part A: 后台 reuse 目录丢失置 auto_cleaned 时补发 automation:run-updated 广播
  const repo = path.join(HOME_DIR, 'r2-imp3-repo');
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'x.txt'), '1\n');
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-m', 'c1'], { cwd: repo });
  await pretrustInProcess(repo);

  const missingWt = path.join(HOME_DIR, 'r2-imp3-repo-worktrees', 'auto-gone-reuse');
  const bcTask = {
    id: crypto.randomUUID(),
    name: 'AutoCleanBroadcast',
    prompt: 'hi',
    cwd: repo,
    executionEnv: 'worktree',
    worktreeBaseRef: null,
    scheduleType: 'manual',
    cronExpr: null,
    timezone: 'UTC',
    nextRunAt: null,
    permissionMode: 'default',
    model: 'r300-unit-model',
    sessionMode: 'reuse',
    lastSessionId: null,
    managedWorktreePath: missingWt,
    managedWorktreeBranch: 'gui/auto-gone-reuse',
    managedWorktreeBaseHead: null,
    timeoutMinutes: 5,
    enabled: false,
    lastRunAt: null,
    lastRunId: null,
    lastRunStatus: null,
    lastOverlapSkippedAt: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const oldRetainedRunId = crypto.randomUUID();
  const newRun = {
    id: crypto.randomUUID(),
    taskId: bcTask.id,
    taskName: bcTask.name,
    cwd: repo,
    effectiveCwd: repo,
    projectHash: null,
    trigger: 'manual',
    scheduledFor: null,
    status: 'running',
    phase: 'executing',
    sessionId: null,
    sessionMode: 'reuse',
    sessionFallback: null,
    executionEnv: 'worktree',
    permissionMode: 'default',
    model: 'r300-unit-model',
    worktree: null,
    headlessDenyCount: 0,
    summary: null,
    errorCode: null,
    error: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    durationMs: null,
    read: true,
    archived: false,
  };
  await store.mutateTasksState((s) => { s.tasks.push(bcTask); });
  await store.mutateRunsState((s) => {
    s.runs.unshift(
      newRun,
      {
        ...newRun,
        id: oldRetainedRunId,
        status: 'succeeded',
        phase: 'done',
        finishedAt: new Date().toISOString(),
        durationMs: 1,
        worktree: { path: missingWt, branch: 'gui/auto-gone-reuse', baseHead: null, status: 'retained', dirtyFileCount: 0, aheadCommitCount: 0 },
      },
    );
  });

  const runnerEvents = [];
  runner._setRunnerDepsForTest({
    broadcast: (evt) => runnerEvents.push(evt),
  });
  sdkCtl.reply = async () => 'ok';
  try {
    const fin = await new Promise((r) => runner.executeRun(bcTask, newRun, { onSettled: (_a, _b, dto) => r(dto) }));
    assert.equal(fin.status, 'succeeded');
    const cleanEvt = runnerEvents.find(
      (e) => e?.type === 'automation:run-updated' && e.run?.id === oldRetainedRunId && e.run?.worktree?.status === 'auto_cleaned',
    );
    assert.ok(cleanEvt, '后台发现 reuse 目录丢失将旧记录标为 auto_cleaned 时必须广播 automation:run-updated');
    assert.ok(cleanEvt.summary, 'auto_cleaned 广播必须携带最新 summary');
  } finally {
    sdkCtl.reply = null;
    runner._setRunnerDepsForTest(null);
  }

  // Part B: submitRun 写 runs.json 抛错释放并发槽后立即拉起 fifoQueue 排队项
  scheduler._resetSchedulerStateForTest();
  await store.mutateTasksState((s) => { s.settings.maxConcurrentRuns = 1; });
  const mkTask = (name) => ({ ...bcTask, id: crypto.randomUUID(), name, cwd: WORK_DIR, executionEnv: 'local', sessionMode: 'new', managedWorktreePath: null, managedWorktreeBranch: null });
  const tP = mkTask('SlotHolder');
  const tQ = mkTask('QueuedWaiter');
  const tE = mkTask('FailingSubmit');
  await store.mutateTasksState((s) => { s.tasks.push(tP, tQ, tE); });

  let qStartedResolve;
  const qStarted = new Promise((r) => { qStartedResolve = r; });
  scheduler._setSchedulerDepsForTest({
    executeRun: (t, r, { onSettled }) => {
      if (t.id === tQ.id) {
        onSettled(r.id, t.id, { ...r, status: 'succeeded', phase: 'done' });
        qStartedResolve();
      }
      // tP 持续占住第 1 槽
    },
  });

  const runsFile = store.runsFilePath();
  let runsBak = null;
  try {
    const pSub = await scheduler.submitRun(tP, { trigger: 'manual' });
    assert.equal(pSub.queued, false);
    const qSub = await scheduler.submitRun(tQ, { trigger: 'manual' });
    assert.equal(qSub.queued, true);

    // 将 maxConcurrentRuns 调高到 2（不经 updateMaxConcurrentRuns），制造第 2 槽空闲且 fifoQueue 中有 tQ 的场景
    await store.mutateTasksState((s) => { s.settings.maxConcurrentRuns = 2; });

    // 让 submitRun(tE) 在写 runs.json 时抛错：拿到第 2 槽 -> 写盘报错 -> catch 释槽并调 drainQueue 拉起 tQ
    runsBak = fs.existsSync(runsFile) ? fs.readFileSync(runsFile) : null;
    fs.rmSync(runsFile, { force: true });
    fs.mkdirSync(runsFile);

    await assert.rejects(
      () => scheduler.submitRun(tE, { trigger: 'manual' }),
      (err) => err?.code === 'AUTO_STORAGE_FAILED',
    );
    // 立刻还原 runs.json 让 drainQueue 的 tQ 正常落盘执行
    fs.rmSync(runsFile, { recursive: true, force: true });
    if (runsBak !== null) fs.writeFileSync(runsFile, runsBak, { mode: 0o600 });
    runsBak = null;

    await Promise.race([
      qStarted,
      new Promise((_, rej) => setTimeout(() => rej(new Error('submitRun 异常释槽后未触发 drainQueue 拉起 tQ')), 2000)),
    ]);
  } finally {
    if (runsBak !== null) {
      fs.rmSync(runsFile, { recursive: true, force: true });
      fs.writeFileSync(runsFile, runsBak, { mode: 0o600 });
    }
    scheduler._setSchedulerDepsForTest(null);
    scheduler._resetSchedulerStateForTest();
  }
});

test('17. 代码重要-4: Windows \\\\?\\ 长路径前缀三处统一剥离（normPath / trustKey / isManagedWorktreeTrustedForInternal / isTrustedSync）', async () => {
  assert.equal(
    wtOps.normPath('\\\\?\\C:\\Users\\Alice\\Repo', 'win32'),
    wtOps.normPath('c:/users/alice/repo', 'win32'),
  );
  assert.equal(
    wtOps.normPath('\\\\?\\UNC\\server\\share\\dir', 'win32'),
    wtOps.normPath('\\\\server\\share\\dir', 'win32'),
  );
  assert.equal(
    trust.trustKey('\\\\?\\D:\\WinRepo\\Sub', 'win32'),
    trust.trustKey('d:\\winrepo\\sub', 'win32'),
  );

  // 端到端模拟 win32 长路径：主仓在 legacy 信任表内，realpath 返回带 \\?\ 前缀，listWorktrees 返回普通盘符路径
  const trustFile = path.join(HOME_DIR, '.claude-gui', 'workspace-trust.json');
  const prevTrustBuf = fs.existsSync(trustFile) ? fs.readFileSync(trustFile) : null;
  try {
    fs.writeFileSync(trustFile, JSON.stringify({
      version: 1,
      legacy: ['d:\\winrepo'],
      ccGui: [],
      snapshotAt: new Date().toISOString(),
    }));
    trust._resetTrustStateForTest();
    // 触发 loadTrustRecords 将 d:\winrepo 载入 records.legacy
    await trust.trustOf(WORK_DIR).catch(() => {});

    const res = await trust.isManagedWorktreeTrustedForInternal({
      mainCwd: 'D:\\WinRepo',
      wtPath: 'D:\\WinRepo-worktrees\\auto-win1',
      platform: 'win32',
      home: 'C:\\Users\\Alice',
      findGitRootFn: async () => 'D:\\WinRepo',
      realpathFn: async (p) => {
        const s = String(p);
        if (/^\\\\\?\\/i.test(s)) return s;
        return `\\\\?\\${s.replace(/\//g, '\\')}`;
      },
      statFn: async () => ({ isDirectory: () => true }),
      checkPathFn: async () => ({ ok: false, code: 'OUTSIDE' }),
      listWorktreesFn: async () => [
        { path: 'D:\\WinRepo', isMain: true, prunable: false },
        { path: 'D:\\WinRepo-worktrees\\auto-win1', isMain: false, prunable: false },
      ],
      trustGateFn: async () => null,
    });
    assert.equal(res.trusted, true, `win32 \\\\?\\ 长路径下 4 条件核验应放行，实际=${JSON.stringify(res)}`);

    // 验证 isTrustedSync 在 win32 下对 realpathSync.native 返回 \\?\ 长路径也能稳定命中 managedWorktreeInternal
    const syncHit = trust.isTrustedSync('D:\\WinRepo-worktrees\\auto-win1', {
      platform: 'win32',
      realpathSyncFn: () => '\\\\?\\D:\\WinRepo-worktrees\\auto-win1',
    });
    assert.equal(syncHit, true, 'isTrustedSync 在 win32 \\\\?\\ 长路径下必须稳定命中 managedWorktreeInternal');
  } finally {
    if (prevTrustBuf !== null) fs.writeFileSync(trustFile, prevTrustBuf);
    else fs.rmSync(trustFile, { force: true });
    trust._resetTrustStateForTest();
    await pretrustInProcess(WORK_DIR);
  }
});

test('18. Windows 网络/非盘符设备路径拦截、合法长路径正向放行与 reuse 建树即持久化', async () => {
  const volPath = '\\\\?\\Volume{01234567-89ab-cdef-0123-456789abcdef}\\wt';
  const globalRootPath = '\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\wt';
  const uncSlash = '//attacker/share/x';
  const uncBack = '\\\\attacker\\share\\a';
  const uncLong = '\\\\?\\UNC\\attacker\\share\\x';
  const forbiddenSet = new Set([volPath, globalRootPath, uncSlash, uncBack, uncLong]);

  const realpathCalls = [];
  const spyRealpath = async (p) => {
    const s = String(p);
    realpathCalls.push(s);
    if (s === 'D:\\WinLink\\auto-win2') return '\\\\?\\D:\\WinRepo-worktrees\\auto-win2';
    return s;
  };

  // 1. sameWorktreePath 对单侧/双侧 UNC、\\?\Volume、\\?\GLOBALROOT 均直接返 false 且 0 次调用 realpathFn
  assert.equal(await wtOps.sameWorktreePath('D:\\Repo\\wt', uncSlash, { platform: 'win32', realpathFn: spyRealpath }), false);
  assert.equal(await wtOps.sameWorktreePath(uncLong, 'D:\\Repo\\wt', { platform: 'win32', realpathFn: spyRealpath }), false);
  assert.equal(await wtOps.sameWorktreePath(uncBack, 'D:\\Repo\\wt', { platform: 'win32', realpathFn: spyRealpath }), false);
  assert.equal(await wtOps.sameWorktreePath(uncSlash, uncSlash, { platform: 'win32', realpathFn: spyRealpath }), false);
  assert.equal(await wtOps.sameWorktreePath(volPath, path.win32.resolve('Volume{01234567-89ab-cdef-0123-456789abcdef}\\wt'), { platform: 'win32', realpathFn: spyRealpath }), false);
  assert.equal(await wtOps.sameWorktreePath(globalRootPath, 'D:\\Repo\\wt', { platform: 'win32', realpathFn: spyRealpath }), false);
  assert.equal(realpathCalls.filter((p) => forbiddenSet.has(p)).length, 0, `sameWorktreePath 对禁止路径调用了 realpathFn: ${JSON.stringify(realpathCalls)}`);

  // 正向断言：合法 Windows 盘符长路径 \\?\D:\... 正常放行且允许走 realpathFn
  const okLong = await wtOps.sameWorktreePath('D:\\WinLink\\auto-win2', '\\\\?\\D:\\WinRepo-worktrees\\auto-win2', {
    platform: 'win32',
    realpathFn: spyRealpath,
  });
  assert.equal(okLong, true, '合法 \\\\?\\D:\\... 盘符长路径应正常放行并经 realpathFn 匹配');
  assert.ok(realpathCalls.includes('\\\\?\\D:\\WinRepo-worktrees\\auto-win2'));

  // 2. isManagedWorktreeTrustedForInternal 条件 3：拦截全部禁止路径（0 次 realpathFn），合法 \\?\D:\... 条目放行且允许 realpathFn
  const cond3Calls = [];
  const res = await trust.isManagedWorktreeTrustedForInternal({
    mainCwd: 'D:\\WinRepo',
    wtPath: 'D:\\WinRepo-worktrees\\auto-win2',
    platform: 'win32',
    home: 'C:\\Users\\Alice',
    findGitRootFn: async () => 'D:\\WinRepo',
    realpathFn: async (p) => {
      const s = String(p);
      cond3Calls.push(s);
      if (s === '\\\\?\\D:\\WinLink\\auto-win2') return '\\\\?\\D:\\WinRepo-worktrees\\auto-win2';
      return s;
    },
    statFn: async () => ({ isDirectory: () => true }),
    checkPathFn: async () => ({ ok: false, code: 'OUTSIDE' }),
    listWorktreesFn: async () => [
      { path: 'D:\\WinRepo', isMain: true, prunable: false },
      { path: uncSlash, isMain: false, prunable: false },
      { path: uncBack, isMain: false, prunable: false },
      { path: uncLong, isMain: false, prunable: false },
      { path: volPath, isMain: false, prunable: false },
      { path: globalRootPath, isMain: false, prunable: false },
      { path: '\\\\?\\D:\\WinLink\\auto-win2', isMain: false, prunable: false },
    ],
    trustGateFn: async () => null,
  });
  assert.equal(res.trusted, true);
  assert.equal(cond3Calls.filter((p) => forbiddenSet.has(p)).length, 0, `条件 3 对禁止路径调用了 realpathFn: ${JSON.stringify(cond3Calls)}`);
  assert.ok(cond3Calls.includes('\\\\?\\D:\\WinLink\\auto-win2'), '合法盘符长路径应允许进入 realpathFn 二次比对');

  // 3. reuse + worktree 建树后回合未结束前即持久化 managedWorktreePath/Branch/BaseHead，且已删任务不回写
  runner._resetRunnerStateForTest();
  runner.installAutomationsRuntime();
  const repo = path.join(HOME_DIR, 'r4-early-persist-repo');
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'a.txt'), '1\n');
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-m', 'c1'], { cwd: repo });
  const repoHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  await pretrustInProcess(repo);

  const earlyTask = {
    id: crypto.randomUUID(),
    name: 'EarlyPersistReuse',
    prompt: 'check mid-turn',
    cwd: repo,
    executionEnv: 'worktree',
    worktreeBaseRef: null,
    scheduleType: 'manual',
    cronExpr: null,
    timezone: 'UTC',
    nextRunAt: null,
    permissionMode: 'default',
    model: 'r300-unit-model',
    sessionMode: 'reuse',
    lastSessionId: null,
    managedWorktreePath: null,
    managedWorktreeBranch: null,
    managedWorktreeBaseHead: null,
    timeoutMinutes: 5,
    enabled: false,
    lastRunAt: null,
    lastRunId: null,
    lastRunStatus: null,
    lastOverlapSkippedAt: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const earlyRun = {
    id: crypto.randomUUID(),
    taskId: earlyTask.id,
    taskName: earlyTask.name,
    cwd: repo,
    effectiveCwd: repo,
    projectHash: null,
    trigger: 'manual',
    scheduledFor: null,
    status: 'running',
    phase: 'executing',
    sessionId: null,
    sessionMode: 'reuse',
    sessionFallback: null,
    executionEnv: 'worktree',
    permissionMode: 'default',
    model: 'r300-unit-model',
    worktree: null,
    headlessDenyCount: 0,
    summary: null,
    errorCode: null,
    error: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    durationMs: null,
    read: true,
    archived: false,
  };
  await store.mutateTasksState((s) => { s.tasks.push(earlyTask); });
  await store.mutateRunsState((s) => { s.runs.push(earlyRun); });

  let midTurnSnapshot = null;
  sdkCtl.reply = async () => {
    // 回合尚未结束（未进 settleRun）时直接查 tasks.json，三个指针字段必须已落盘
    midTurnSnapshot = (await store.readTasksState()).tasks.find((t) => t.id === earlyTask.id);
    return 'ok';
  };
  try {
    const fin = await new Promise((r) => runner.executeRun(earlyTask, earlyRun, { onSettled: (_a, _b, dto) => r(dto) }));
    assert.equal(fin.status, 'succeeded');
    assert.ok(midTurnSnapshot?.managedWorktreePath, '建树后回合未结束前 managedWorktreePath 必须已落盘');
    assert.ok(midTurnSnapshot?.managedWorktreeBranch?.startsWith('gui/auto-'));
    assert.equal(midTurnSnapshot?.managedWorktreeBaseHead, repoHead);

    // isTaskDeleted 为真时建树后不得回写任务表
    const delTask = { ...earlyTask, id: crypto.randomUUID(), name: 'DeletedSkipPersist' };
    const delRun = { ...earlyRun, id: crypto.randomUUID(), taskId: delTask.id, taskName: delTask.name };
    await store.mutateTasksState((s) => { s.tasks.push(delTask); });
    await store.mutateRunsState((s) => { s.runs.push(delRun); });

    runner._setRunnerDepsForTest({
      createManagedWorktree: async (opts) => {
        const created = await wtOps.createManagedWorktree(opts);
        runner.markTaskDeleted(delTask.id);
        return created;
      },
    });
    const finDel = await new Promise((r) => runner.executeRun(delTask, delRun, { onSettled: (_a, _b, dto) => r(dto) }));
    assert.equal(finDel.status, 'succeeded');
    const persistedDel = (await store.readTasksState()).tasks.find((t) => t.id === delTask.id);
    assert.equal(persistedDel.managedWorktreePath, null, 'isTaskDeleted 为真时建树后绝不得回写托管工作树指针');
    assert.equal(persistedDel.managedWorktreeBaseHead, null);
  } finally {
    sdkCtl.reply = null;
    runner._setRunnerDepsForTest(null);
    runner._resetRunnerStateForTest();
  }
});
