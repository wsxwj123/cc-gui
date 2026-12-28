#!/usr/bin/env node
// r320-chat-async-fs 白盒单测（R217-3）：
// 覆盖 statWithin（正常/ENOENT/非法入参/Windows UNC 零碰盘/超时不阻塞/滞后 reject 吞噬/并发去重）、
// contextHintsMatchAsync（正常/符号链/大小写/projectHash 短路/复用 meta.canonicalCwd/超时）、
// chatCompatKeyAsync（与同步 chatCompatKey 逐字一致/项目 settings mtime/bumpMcpWorkspaceEpoch/慢盘降级）、
// slotProjectDirName win32 异步限时与外部 realpathOf 兼容契约，以及 chat.js 路由体零同步 statSync 源码哨兵。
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

const { statWithin, canonicalCwd } = safePath;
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

  console.log('[2. contextHintsMatchAsync]');
  await check('正常匹配、不同目录拒绝、符号链收敛、尾斜杠、Windows 大小写归一', async () => {
    const realDir = path.join(TMP, 'ctx-real');
    const otherDir = path.join(TMP, 'ctx-other');
    const linkDir = path.join(TMP, 'ctx-link');
    fs.mkdirSync(realDir, { recursive: true });
    fs.mkdirSync(otherDir, { recursive: true });
    fs.symlinkSync(realDir, linkDir);

    const meta = { projectHash: 'Proj-Hash', cwd: realDir, canonicalCwd: canonicalCwd(realDir) };
    assert.equal(await contextHintsMatchAsync({ projectHash: 'Proj-Hash', cwd: realDir }, meta), true);
    assert.equal(await contextHintsMatchAsync({ projectHash: 'Proj-Hash', cwd: linkDir }, meta), true, '符号链接别名应匹配');
    assert.equal(await contextHintsMatchAsync({ projectHash: 'Proj-Hash', cwd: `${realDir}/` }, meta), true, '尾斜杠应匹配');
    assert.equal(await contextHintsMatchAsync({ projectHash: 'Proj-Hash', cwd: otherDir }, meta), false, '不同目录应拒绝');

    // 无 meta.canonicalCwd 时异步解析 meta.cwd
    assert.equal(await contextHintsMatchAsync({ projectHash: 'Proj-Hash', cwd: linkDir }, { projectHash: 'Proj-Hash', cwd: realDir }), true);

    // Windows 大小写与正反斜杠归一
    const winMeta = { projectHash: 'c--users-dev-app', cwd: 'C:\\Users\\Dev\\App' };
    assert.equal(
      await contextHintsMatchAsync(
        { projectHash: 'C--Users-Dev-App', cwd: 'c:/users/dev/app/' },
        winMeta,
        { platform: 'win32', realpathOf: async (p) => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); } },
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
    const realTmp = canonicalCwd(TMP);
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

  console.log('[3. chatCompatKeyAsync]');
  await check('与同步 chatCompatKey 逐字一致（含项目 settings.json / settings.local.json 与 bumpMcpWorkspaceEpoch）', async () => {
    const wsA = path.join(TMP, 'compat-ws-a');
    const wsB = path.join(TMP, 'compat-ws-b');
    fs.mkdirSync(path.join(wsA, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(wsB, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(wsA, '.claude', 'settings.json'), '{"a":1}');
    fs.writeFileSync(path.join(wsA, '.claude', 'settings.local.json'), '{"b":2}');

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
  await check('win32 生产走异步限时 canonicalCwdWithin，超时返回 null；注入 realpathOf 时不触发外部 realpathOf', async () => {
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
  await check('POST /api/chat、POST /api/chat/btw、GET /api/context/:sessionId 路由体内零同步 statSync(workingDir)/statSync(cwd)', () => {
    const chatPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'server', 'routes', 'chat.js');
    const src = fs.readFileSync(chatPath, 'utf8');
    const stripComments = (s) => s.replace(/\/\/.*$/gm, '');

    // POST /api/chat 主处理段：workingDir 校验至 reuseKey 计算
    const chatPostStart = src.indexOf('const workingDir = cwd;');
    const chatPostEnd = src.indexOf('const tryReuseIdleSlot = async () => {', chatPostStart);
    assert.ok(chatPostStart > 0 && chatPostEnd > chatPostStart);
    const chatPostCode = stripComments(src.slice(chatPostStart, chatPostEnd));
    assert.doesNotMatch(chatPostCode, /\bstatSync\s*\(\s*workingDir\b/, 'POST /api/chat 不得存在同步 statSync(workingDir)');
    assert.match(chatPostCode, /await\s+statWithin\s*\(\s*workingDir\s*\)/, 'POST /api/chat 须使用 await statWithin(workingDir)');
    assert.match(chatPostCode, /await\s+precomputeCompatWorkspaceFs\s*\(\s*workingDir\s*\)/, 'POST /api/chat 须异步预计算工作区兼容键 FS');

    // POST /api/chat/btw 路由体
    const btwStart = src.indexOf("router.post('/chat/btw'");
    const btwEnd = src.indexOf('function parseTokNum(', btwStart);
    assert.ok(btwStart > 0 && btwEnd > btwStart);
    const btwCode = stripComments(src.slice(btwStart, btwEnd));
    assert.doesNotMatch(btwCode, /\bstatSync\s*\(\s*cwd\b/, 'POST /api/chat/btw 不得存在同步 statSync(cwd)');
    assert.match(btwCode, /await\s+statWithin\s*\(\s*cwd\s*\)/, 'POST /api/chat/btw 须使用 await statWithin(cwd)');

    // trustedContextMeta
    const metaStart = src.indexOf('async function trustedContextMeta(');
    const metaEnd = src.indexOf('export function contextHintsMatch(', metaStart);
    assert.ok(metaStart > 0 && metaEnd > metaStart);
    const metaCode = stripComments(src.slice(metaStart, metaEnd));
    assert.doesNotMatch(metaCode, /\bcanonicalCwd\s*\(/, 'trustedContextMeta 不得存在同步 canonicalCwd(');
    assert.match(metaCode, /await\s+canonicalCwdWithin\s*\(\s*cwd\s*\)/, 'trustedContextMeta 须使用 await canonicalCwdWithin(cwd)');

    // GET /api/context/:sessionId 路由体
    const ctxStart = src.indexOf("router.get('/context/:sessionId'");
    const ctxCode = stripComments(src.slice(ctxStart));
    assert.doesNotMatch(ctxCode, /\bstatSync\s*\(\s*cwd\b/, 'GET /api/context/:sessionId 不得存在同步 statSync(cwd)');
    assert.match(ctxCode, /await\s+contextHintsMatchAsync\s*\(/, 'GET /api/context/:sessionId 须使用 await contextHintsMatchAsync(');
    assert.match(ctxCode, /await\s+statWithin\s*\(\s*cwd\s*\)/, 'GET /api/context/:sessionId 须使用 await statWithin(cwd)');
  });
} finally {
  process.env.HOME = SAVED_HOME;
  if (SAVED_PROFILE === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = SAVED_PROFILE;
  fs.rmSync(TMP, { recursive: true, force: true });
}

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
