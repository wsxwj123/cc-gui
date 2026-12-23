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
