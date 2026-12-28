#!/usr/bin/env node
// r320-chat-async-fs 白盒单测（R217-3）：
// 覆盖 statWithin（正常/ENOENT/非法入参/Windows UNC 零碰盘/超时不阻塞/滞后 reject 吞噬/并发去重/按卷熔断与隔离恢复）、
// canonicalCwd 与 canonicalCwdWithin 同走 binding.realpath 口径一致、
// contextHintsMatchAsync（正常/符号链/大小写/projectHash 短路/复用 meta.canonicalCwd/超时）、
// chatCompatKeyAsync（与同步 chatCompatKey 逐字一致/项目 settings mtime/bumpMcpWorkspaceEpoch/慢盘降级）、
// slotProjectDirName win32 异步限时与零测试特判，以及 chat.js / safe-path.js 关键源码哨兵。
// Run: node tests/unit/check-r320-chat-async-fs.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r320-unit-')));
const HOME = path.join(TMP, 'home');
for (const d of [path.join(HOME, '.claude', 'projects'), path.join(HOME, '.claude-gui')]) {
  fs.mkdirSync(d, { recursive: true });
}
const SAVED_HOME = process.env.HOME;
const SAVED_PROFILE = process.env.USERPROFILE;
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
process.env.CGUI_DISABLE_FILE_WATCHER = '1';
for (const k of Object.keys(process.env)) {
  if (/^ANTHROPIC_/.test(k) || k === 'CLAUDE_CONFIG_DIR') delete process.env[k];
}

const safePath = await import('../../server/utils/safe-path.js');
const chatMod = await import('../../server/routes/chat.js');

const { statWithin, canonicalCwd, canonicalCwdWithin, isVolumeStuck } = safePath;
const {
  chatCompatKey,
  chatCompatKeyAsync,
  bumpMcpWorkspaceEpoch,
  contextHintsMatchAsync,
  slotProjectDirName,
} = chatMod;

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push(true);
    console.log(`  ok   ${name}`);
  } catch (e) {
    results.push(false);
    console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 5).join('\n       ')}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hang = () => new Promise(() => {});

try {
  console.log('[1. statWithin]');
  await check('正常目录、普通文件、ENOENT 精确区分 { stat } 与 { error }', async () => {
    const dir = path.join(TMP, 'stat-dir');
    const file = path.join(dir, 'sample.txt');
    const missing = path.join(dir, 'nope');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, 'hello');

    const d = await statWithin(dir, { timeoutMs: 300 });
    assert.equal(d.timedOut, undefined);
    assert.equal(d.error, undefined);
    assert.equal(d.stat.isDirectory(), true);

    const f = await statWithin(file, { timeoutMs: 300 });
    assert.equal(f.stat.isDirectory(), false);
    assert.equal(f.stat.isFile(), true);

    const m = await statWithin(missing, { timeoutMs: 300 });
    assert.equal(m.stat, undefined);
    assert.equal(m.timedOut, undefined);
    assert.equal(m.error?.code, 'ENOENT');
  });

  await check('空/非字符串路径返回 EINVAL 且零碰盘', async () => {
    let calls = 0;
    const spy = async () => { calls += 1; return null; };
    for (const bad of ['', '   ', null, undefined, 123, {}]) {
      const r = await statWithin(bad, { statOf: spy });
      assert.equal(r.error?.code, 'EINVAL', `bad=${JSON.stringify(bad)}`);
      assert.equal(r.stat, undefined);
    }
    assert.equal(calls, 0);
  });

  await check('Windows UNC / 设备网络形态返回 ENETUNREACH 且零碰盘', async () => {
    let calls = 0;
    const spy = async () => { calls += 1; return { isDirectory: () => true }; };
    for (const unc of ['\\\\fileserver\\share\\proj', '//fileserver/share', '  \\\\host\\share', '\\\\?\\C:\\proj', '\\\\.\\pipe\\x']) {
      const r = await statWithin(unc, { platform: 'win32', statOf: spy });
      assert.equal(r.error?.code, 'ENETUNREACH', `unc=${unc}`);
      assert.equal(r.stat, undefined);
    }
    assert.equal(calls, 0);
  });

  await check('慢盘超时返回 timedOut 且不阻塞事件循环，timeoutMs<=0 不触发 statOf', async () => {
    let zeroCalls = 0;
    const z = await statWithin(TMP, { timeoutMs: 0, statOf: async () => { zeroCalls += 1; return null; } });
    assert.equal(z.timedOut, true);
    assert.equal(zeroCalls, 0);

    let ticks = 0;
    const ticker = setInterval(() => { ticks += 1; }, 15);
    const t0 = Date.now();
    let res;
    try {
      res = await statWithin(TMP, { timeoutMs: 80, statOf: hang });
    } finally {
      clearInterval(ticker);
    }
    assert.equal(res.timedOut, true);
    assert.ok(Date.now() - t0 < 500);
    assert.ok(ticks >= 2, `ticks=${ticks}`);
  });

  await check('超时后滞后 reject 必须被吞噬，不产生 unhandledRejection', async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const lateReject = () => new Promise((_, reject) => {
        setTimeout(() => reject(Object.assign(new Error('late disk failure'), { code: 'EIO' })), 70);
      });
      const r = await statWithin(path.join(TMP, 'late-reject-target'), { timeoutMs: 25, statOf: lateReject });
      assert.equal(r.timedOut, true);
      await sleep(120);
      assert.deepEqual(unhandled, [], '滞后 reject 不得冒泡为 unhandledRejection');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  await check('同路径在途并发去重，落定后清理可再次查询', async () => {
    let calls = 0;
    const target = path.join(TMP, 'dedup-target');
    const slowOk = async () => {
      calls += 1;
      await sleep(30);
      return { isDirectory: () => true, mtimeMs: calls };
    };
    const [a, b, c] = await Promise.all([
      statWithin(target, { timeoutMs: 300, statOf: slowOk }),
      statWithin(target, { timeoutMs: 300, statOf: slowOk }),
      statWithin(target, { timeoutMs: 300, statOf: slowOk }),
    ]);
    assert.equal(calls, 1, '同路径并发只发起一次 statOf');
    assert.equal(a.stat.mtimeMs, 1);
    assert.equal(b.stat.mtimeMs, 1);
    assert.equal(c.stat.mtimeMs, 1);

    const again = await statWithin(target, { timeoutMs: 300, statOf: slowOk });
    assert.equal(calls, 2, '落定清理后再次调用应发起新请求');
    assert.equal(again.stat.mtimeMs, 2);
  });

  await check('按卷熔断：同卷不同路径短路不碰盘，probe 不误伤 gate，底层释放后自动恢复', async () => {
    const calls = [];
    let releaseFirst;
    let firstBlocked = true;
    const controllableStat = (p) => {
      calls.push(p);
      if (firstBlocked && p === '/Volumes/r320-nas/proj-a') {
        return new Promise((resolve) => {
          releaseFirst = () => {
            firstBlocked = false;
            resolve({ isDirectory: () => true, mtimeMs: 1 });
          };
        });
      }
      return Promise.resolve({ isDirectory: () => true, mtimeMs: 2 });
    };

    // 1. 首次超时打下 probe 熔断标记
    const r1 = await statWithin('/Volumes/r320-nas/proj-a', {
      platform: 'darwin',
      timeoutMs: 40,
      statOf: controllableStat,
    });
    assert.deepEqual(r1, { timedOut: true });
    assert.equal(isVolumeStuck('/Volumes/r320-nas/any', { platform: 'darwin', realpathOf: controllableStat }), true);
    assert.equal(isVolumeStuck('/Volumes/r320-nas/any', { platform: 'darwin', realpathOf: controllableStat, kind: 'gate' }), false);

    // 2. 同卷不同路径 probe 立即短路不碰盘
    const t0 = Date.now();
    const r2 = await statWithin('/Volumes/r320-nas/proj-b', {
      platform: 'darwin',
      timeoutMs: 200,
      statOf: controllableStat,
    });
    assert.deepEqual(r2, { timedOut: true, stuck: true });
    assert.ok(Date.now() - t0 < 80, '熔断短路期间不得等待');
    assert.deepEqual(calls, ['/Volumes/r320-nas/proj-a'], '同卷子路径不得再次调用 statOf');

    // 3. probe 标记不误伤 gate，不影响其他卷，且与另一自定义桩及默认 DEFAULT_VOLUME_FS 桶互不串桶
    const rGate = await statWithin('/Volumes/r320-nas/proj-gate', {
      platform: 'darwin',
      timeoutMs: 200,
      statOf: controllableStat,
      stuckKind: 'gate',
    });
    assert.equal(rGate.stat?.mtimeMs, 2, 'probe 标记不得阻断 gate 请求');
    const rOther = await statWithin('/Volumes/r320-other/proj-c', {
      platform: 'darwin',
      timeoutMs: 200,
      statOf: controllableStat,
    });
    assert.equal(rOther.stat?.mtimeMs, 2, '其他卷不得受影响');
    const isolatedStub = async () => ({ isDirectory: () => true, mtimeMs: 7 });
    const rIsolated = await statWithin('/Volumes/r320-nas/proj-b', {
      platform: 'darwin',
      timeoutMs: 200,
      statOf: isolatedStub,
    });
    assert.equal(rIsolated.stat?.mtimeMs, 7, '不同自定义 statOf 桩之间不得串桶');
    assert.equal(
      isVolumeStuck('/Volumes/r320-nas/proj-b', { platform: 'darwin' }),
      false,
      '自定义 statOf 桩超时不得污染生产默认 DEFAULT_VOLUME_FS 桶',
    );

    // 4. 释放底层挂起 Promise 后，同卷熔断自动清除并恢复正常
    releaseFirst();
    await sleep(15);
    assert.equal(isVolumeStuck('/Volumes/r320-nas/proj-b', { platform: 'darwin', realpathOf: controllableStat }), false);
    const rRecovered = await statWithin('/Volumes/r320-nas/proj-b', {
      platform: 'darwin',
      timeoutMs: 200,
      statOf: controllableStat,
    });
    assert.equal(rRecovered.stat?.mtimeMs, 2, '底层释放后同卷请求应自动恢复');

    // 5. Windows 盘符卷：gate 超时后同时熔断 probe 与 gate，reject 释放同样清除
    let rejectWin;
    const winCalls = [];
    const winStub = (p) => {
      winCalls.push(p);
      if (p === 'Z:\\proj-1') return new Promise((_, reject) => { rejectWin = reject; });
      return Promise.resolve({ isDirectory: () => true, mtimeMs: 9 });
    };
    const w1 = await statWithin('Z:\\proj-1', { platform: 'win32', timeoutMs: 30, statOf: winStub, stuckKind: 'gate' });
    assert.deepEqual(w1, { timedOut: true });
    const w2 = await statWithin('z:\\proj-2', { platform: 'win32', timeoutMs: 200, statOf: winStub, stuckKind: 'probe' });
    assert.deepEqual(w2, { timedOut: true, stuck: true }, 'gate 熔断须覆盖同盘符 probe');
    assert.deepEqual(winCalls, ['Z:\\proj-1']);
    rejectWin(Object.assign(new Error('offline'), { code: 'EIO' }));
    await sleep(15);
    const w3 = await statWithin('z:\\proj-2', { platform: 'win32', timeoutMs: 200, statOf: winStub, stuckKind: 'probe' });
    assert.equal(w3.stat?.mtimeMs, 9, '滞后 reject 后卷标记也须自动清除');
  });

  console.log('[2. contextHintsMatchAsync]');
  await check('正常匹配、不同目录拒绝、符号链收敛、尾斜杠、Windows 大小写归一', async () => {
    const realDir = path.join(TMP, 'ctx-real');
    const otherDir = path.join(TMP, 'ctx-other');
    const linkDir = path.join(TMP, 'ctx-link');
    fs.mkdirSync(realDir, { recursive: true });
    fs.mkdirSync(otherDir, { recursive: true });

    let symlinkCreated = false;
    try {
      fs.symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : undefined);
      symlinkCreated = true;
    } catch (e) {
      if (e?.code !== 'EPERM') throw e;
    }

    const { canonical } = await canonicalCwdWithin(realDir);
    assert.ok(canonical, 'canonicalCwdWithin 须返回非空 canonical');
    const meta = { projectHash: 'Proj-Hash', cwd: realDir, canonicalCwd: canonical };
    assert.equal(await contextHintsMatchAsync({ projectHash: 'Proj-Hash', cwd: realDir }, meta), true);
    assert.equal(await contextHintsMatchAsync({ projectHash: 'Proj-Hash', cwd: `${realDir}/` }, meta), true, '尾斜杠应匹配');
    assert.equal(await contextHintsMatchAsync({ projectHash: 'Proj-Hash', cwd: otherDir }, meta), false, '不同目录应拒绝');
    if (symlinkCreated) {
      assert.equal(await contextHintsMatchAsync({ projectHash: 'Proj-Hash', cwd: linkDir }, meta), true, '符号链接别名应匹配');
      assert.equal(await contextHintsMatchAsync({ projectHash: 'Proj-Hash', cwd: linkDir }, { projectHash: 'Proj-Hash', cwd: realDir }), true);
    }

    // Windows 大小写与正反斜杠归一
    const winMeta = { projectHash: 'c--users-dev-app', cwd: 'C:\\Users\\Dev\\App' };
    assert.equal(
      await contextHintsMatchAsync(
        { projectHash: 'C--Users-Dev-App', cwd: 'c:/users/dev/app/' },
        winMeta,
        { platform: 'win32', realpathOf: async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); } },
      ),
      true,
      'win32 下 projectHash 与 cwd 大小写及分隔符均应归一匹配',
    );
  });

  await check('projectHash 不匹配短路零碰盘；已有 meta.canonicalCwd 时不重复解析 meta.cwd；慢盘超时返回 false', async () => {
    let calls = 0;
    const spy = async () => { calls += 1; return TMP; };
    assert.equal(
      await contextHintsMatchAsync({ projectHash: 'wrong', cwd: TMP }, { projectHash: 'right', cwd: TMP }, { realpathOf: spy }),
      false,
    );
    assert.equal(calls, 0, 'projectHash 不匹配应直接短路，不触盘');

    // 空 cwd 也不触盘
    assert.equal(
      await contextHintsMatchAsync({ projectHash: 'right', cwd: '   ' }, { projectHash: 'right', cwd: TMP }, { realpathOf: spy }),
      true,
    );
    assert.equal(calls, 0);

    // meta.canonicalCwd 已有时仅解析 request.cwd 一次
    const { canonical: realTmp } = await canonicalCwdWithin(TMP);
    const seen = [];
    const tracking = async (p) => { seen.push(p); return realTmp; };
    assert.equal(
      await contextHintsMatchAsync(
        { projectHash: 'h', cwd: TMP },
        { projectHash: 'h', cwd: '/should/not/probe', canonicalCwd: realTmp },
        { realpathOf: tracking },
      ),
      true,
    );
    assert.deepEqual(seen, [TMP]);

    // 慢盘超时返回 false 且不阻塞事件循环
    let ticks = 0;
    const ticker = setInterval(() => { ticks += 1; }, 15);
    let ok;
    try {
      ok = await contextHintsMatchAsync(
        { projectHash: 'h', cwd: TMP },
        { projectHash: 'h', cwd: TMP },
        { timeoutMs: 80, realpathOf: hang },
      );
    } finally {
      clearInterval(ticker);
    }
    assert.equal(ok, false);
    assert.ok(ticks >= 2, `ticks=${ticks}`);
  });

  console.log('[3. chatCompatKeyAsync & canonicalCwd 口径对齐]');
  await check('与同步 chatCompatKey 逐字一致（含未预解析原始目录 canonicalCwd/canonicalCwdWithin 一致、项目 settings 与 bumpMcpWorkspaceEpoch）', async () => {
    const wsA = path.join(TMP, 'compat-ws-a');
    const wsB = path.join(TMP, 'compat-ws-b');
    fs.mkdirSync(path.join(wsA, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(wsB, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(wsA, '.claude', 'settings.json'), '{"a":1}');
    fs.writeFileSync(path.join(wsA, '.claude', 'settings.local.json'), '{"b":2}');

    // 用未经 realpathSync 预解析的 mkdtempSync 原始路径验证 canonicalCwd 与 canonicalCwdWithin 逐字节一致
    const rawTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r320-raw-parity-'));
    try {
      const syncRaw = canonicalCwd(rawTmp);
      const asyncRaw = await canonicalCwdWithin(rawTmp);
      assert.equal(asyncRaw.timedOut, undefined);
      assert.equal(asyncRaw.canonical, syncRaw, '未预先 realpathSync 的原始目录上 canonicalCwd 与 canonicalCwdWithin 须逐字节一致');
    } finally {
      fs.rmSync(rawTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }

    const baseArgs = (workingDir) => ({
      workingDir,
      appendSystemPrompt: 'extra',
      promptSuggestions: false,
      globalRead: false,
      dirs: [],
      maxBudgetUsd: null,
      acw: null,
      genui: true,
    });

    const syncA0 = chatCompatKey(baseArgs(wsA));
    const asyncA0 = await chatCompatKeyAsync(baseArgs(wsA));
    assert.equal(asyncA0, syncA0, '初始状态下同步/异步兼容键须逐字一致');
    assert.ok(JSON.parse(asyncA0).projSettingsMtime > 0, '应计入工作区 settings mtime');

    // 修改 settings.local.json 后同步/异步同步演进且仍逐字一致
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(wsA, '.claude', 'settings.local.json'), later, later);
    const syncA1 = chatCompatKey(baseArgs(wsA));
    const asyncA1 = await chatCompatKeyAsync(baseArgs(wsA));
    assert.notEqual(asyncA1, asyncA0);
    assert.equal(asyncA1, syncA1);

    // bumpMcpWorkspaceEpoch 场景：wsA 带 mcpWs:1，wsB 不受牵连
    const epoch = bumpMcpWorkspaceEpoch(wsA);
    assert.equal(epoch, 1);
    const syncA2 = chatCompatKey(baseArgs(wsA));
    const asyncA2 = await chatCompatKeyAsync(baseArgs(wsA));
    assert.equal(asyncA2, syncA2, 'bumpMcpWorkspaceEpoch 后同步/异步兼容键仍须逐字一致');
    assert.equal(JSON.parse(asyncA2).mcpWs, 1);
    const syncB = chatCompatKey(baseArgs(wsB));
    const asyncB = await chatCompatKeyAsync(baseArgs(wsB));
    assert.equal(asyncB, syncB);
    assert.equal(Object.hasOwn(JSON.parse(asyncB), 'mcpWs'), false);

    // 慢盘降级：statOf 与 realpathOf 同时挂起，在超时内降级为 projSettingsMtime=0 且不含 mcpWs
    let ticks = 0;
    const ticker = setInterval(() => { ticks += 1; }, 15);
    const t0 = Date.now();
    let degraded;
    try {
      degraded = await chatCompatKeyAsync(baseArgs(wsA), { timeoutMs: 80, statOf: hang, realpathOf: hang });
    } finally {
      clearInterval(ticker);
    }
    assert.ok(Date.now() - t0 < 500);
    assert.ok(ticks >= 2, `ticks=${ticks}`);
    const parsed = JSON.parse(degraded);
    assert.equal(parsed.projSettingsMtime, 0);
    assert.equal(Object.hasOwn(parsed, 'mcpWs'), false);
    assert.equal(Object.keys(parsed).some((k) => /pre/i.test(k)), false, '内部预计算结果不得泄露为 JSON 字段');
  });

  console.log('[4. slotProjectDirName win32]');
  await check('win32 统一走异步限时 canonicalCwdWithin，超时返回 null；注入 realpathOf 时不触发外部 realpathOf', async () => {
    const winCwd = 'C:\\Users\\Admin\\Proj';
    const slot = { cwd: winCwd, projectDirName: 'keep-me', projectDirNameFor: winCwd };
    assert.equal(await slotProjectDirName(slot, { platform: 'win32' }), 'c--users-admin-proj');
    assert.equal(slot.projectDirName, 'keep-me', 'win32 不改写 slot.projectDirName');
    assert.equal(await slotProjectDirName(slot, { platform: 'win32', timeoutMs: 0 }), null, 'win32 超时返回 null');
    let called = false;
    assert.equal(
      await slotProjectDirName(slot, { platform: 'win32', realpathOf: async () => { called = true; return winCwd; } }),
      'c--users-admin-proj',
    );
    assert.equal(called, false, 'win32 传入外部 realpathOf 时不得触发它');
  });

  console.log('[5. 源码哨兵]');
  await check('路由体零同步 statSync、/context 超时 fail-closed、slotProjectDirName 无测试特判、默认 FS 共享熔断桶', () => {
    const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
    const chatSrc = fs.readFileSync(path.join(repoRoot, 'server', 'routes', 'chat.js'), 'utf8');
    const safeSrc = fs.readFileSync(path.join(repoRoot, 'server', 'utils', 'safe-path.js'), 'utf8');
    const stripComments = (s) => s.replace(/\/\/.*$/gm, '');

    // safe-path: 生产默认 realpathPromise 与 statPromise 共享 DEFAULT_VOLUME_FS
    assert.match(safeSrc, /fsFn === realpathPromise \|\| fsFn === statPromise/);

    // slotProjectDirName: win32 分支不得存在 resolveOpts.realpathOf 测试特判或同步 canonicalCwd 回退
    const slotStart = chatSrc.indexOf('export async function slotProjectDirName(');
    const slotEnd = chatSrc.indexOf('export function turnCompleteProjectHash(', slotStart);
    const slotCode = stripComments(chatSrc.slice(slotStart, slotEnd));
    assert.doesNotMatch(slotCode, /resolveOpts\.realpathOf/, 'slotProjectDirName 不得含 resolveOpts.realpathOf 特判');
    assert.doesNotMatch(slotCode, /\bcanonicalCwd\s*\(/, 'slotProjectDirName 不得回退同步 canonicalCwd');

    // POST /api/chat 主处理段：workingDir 校验至 reuseKey 计算
    const chatPostStart = chatSrc.indexOf('const workingDir = cwd;');
    const chatPostEnd = chatSrc.indexOf('const tryReuseIdleSlot = async () => {', chatPostStart);
    assert.ok(chatPostStart > 0 && chatPostEnd > chatPostStart);
    const chatPostCode = stripComments(chatSrc.slice(chatPostStart, chatPostEnd));
    assert.doesNotMatch(chatPostCode, /\bstatSync\s*\(\s*workingDir\b/, 'POST /api/chat 不得存在同步 statSync(workingDir)');
    assert.match(chatPostCode, /await\s+statWithin\s*\(\s*workingDir\s*\)/, 'POST /api/chat 须使用 await statWithin(workingDir)');
    assert.match(chatPostCode, /await\s+precomputeCompatWorkspaceFs\s*\(\s*workingDir\s*\)/, 'POST /api/chat 须异步预计算工作区兼容键 FS');

    // POST /api/chat/btw 路由体
    const btwStart = chatSrc.indexOf("router.post('/chat/btw'");
    const btwEnd = chatSrc.indexOf('function parseTokNum(', btwStart);
    assert.ok(btwStart > 0 && btwEnd > btwStart);
    const btwCode = stripComments(chatSrc.slice(btwStart, btwEnd));
    assert.doesNotMatch(btwCode, /\bstatSync\s*\(\s*cwd\b/, 'POST /api/chat/btw 不得存在同步 statSync(cwd)');
    assert.match(btwCode, /await\s+statWithin\s*\(\s*cwd\s*\)/, 'POST /api/chat/btw 须使用 await statWithin(cwd)');

    // trustedContextMeta
    const metaStart = chatSrc.indexOf('async function trustedContextMeta(');
    const metaEnd = chatSrc.indexOf('export function contextHintsMatch(', metaStart);
    assert.ok(metaStart > 0 && metaEnd > metaStart);
    const metaCode = stripComments(chatSrc.slice(metaStart, metaEnd));
    assert.doesNotMatch(metaCode, /\bcanonicalCwd\s*\(/, 'trustedContextMeta 不得存在同步 canonicalCwd(');
    assert.match(metaCode, /await\s+canonicalCwdWithin\s*\(\s*cwd\s*\)/, 'trustedContextMeta 须使用 await canonicalCwdWithin(cwd)');

    // GET /api/context/:sessionId 路由体：超时须在 isWorkspaceTrusted 与 getContextUsage 前 fail-closed 返 400
    const ctxStart = chatSrc.indexOf("router.get('/context/:sessionId'");
    const ctxCode = stripComments(chatSrc.slice(ctxStart));
    assert.doesNotMatch(ctxCode, /\bstatSync\s*\(\s*cwd\b/, 'GET /api/context/:sessionId 不得存在同步 statSync(cwd)');
    assert.match(ctxCode, /await\s+contextHintsMatchAsync\s*\(/, 'GET /api/context/:sessionId 须使用 await contextHintsMatchAsync(');
    assert.match(ctxCode, /await\s+statWithin\s*\(\s*cwd\s*\)/, 'GET /api/context/:sessionId 须使用 await statWithin(cwd)');
    const iTimeoutGuard = ctxCode.indexOf('if (cwdStat.timedOut)');
    const iTrust = ctxCode.indexOf('isWorkspaceTrusted(cwd)');
    const iFastPath = ctxCode.indexOf('getContextUsage');
    assert.ok(iTimeoutGuard > 0 && iTimeoutGuard < iTrust && iTrust < iFastPath, 'statWithin 超时须在信任门禁和快路之前 fail-closed');
    const timeoutGuardBlock = ctxCode.slice(iTimeoutGuard, iTrust);
    assert.match(timeoutGuardBlock, /return\s+res\.status\(400\)\.json\([\s\S]*?'context-cwd-invalid'/, 'if (cwdStat.timedOut) 分支体须直接 return res.status(400) 并返回 context-cwd-invalid');
  });
} finally {
  if (SAVED_HOME === undefined) delete process.env.HOME;
  else process.env.HOME = SAVED_HOME;
  if (SAVED_PROFILE === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = SAVED_PROFILE;
  fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
