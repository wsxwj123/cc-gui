#!/usr/bin/env node
// r302-sidebar-pin-filter 专项单元测试（后端纯函数/安全/侧车标记/路由 singleflight & 100 上限 + 前端筛选/置顶/多选/状态回滚/更多降噪）
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLIENT_DIR = path.join(ROOT, 'client');
const requireCjs = createRequire(import.meta.url);

// 隔离临时 HOME（绝不触碰真实用户目录）
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r302-unit-')));
const HOME = path.join(TMP, 'home');
const PROJECTS_DIR = path.join(HOME, '.claude', 'projects');
const GUI_DIR = path.join(HOME, '.claude-gui');
fs.mkdirSync(PROJECTS_DIR, { recursive: true });
fs.mkdirSync(GUI_DIR, { recursive: true });

process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
process.env.CGUI_DISABLE_FILE_WATCHER = '1';
for (const k of Object.keys(process.env)) {
  if (/^ANTHROPIC_/.test(k) || /^(https?|all)_proxy$/i.test(k) || k === 'CLAUDE_CONFIG_DIR') delete process.env[k];
}

const { default: express } = await import('express');
const prefsMod = await import('../../server/routes/prefs.js');
const readerMod = await import('../../server/services/session-reader.js');
const autoStoreMod = await import('../../server/services/automations-store.js');
const autoRunnerMod = await import('../../server/services/automations-runner.js');
const dotsMod = await import('../../client/src/utils/sessionDots.js');
const titleMod = await import('../../client/src/utils/sessionTitle.js');
const panelMod = await import('../../client/src/utils/projectPanel.js');

let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

function seedJsonl(projDir, sid, { cwd = '/tmp/ws', prompt = 'hello world', archived = false, automation = false } = {}) {
  const now = new Date().toISOString();
  const lines = [
    { type: 'summary', summary: prompt, leafUuid: `${sid}-a1` },
    { type: 'user', cwd, sessionId: sid, uuid: `${sid}-u0`, parentUuid: null, timestamp: now, message: { role: 'user', content: prompt } },
    { type: 'assistant', cwd, sessionId: sid, uuid: `${sid}-a1`, parentUuid: `${sid}-u0`, timestamp: now, message: { id: 'm1', role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'ok' }] } },
  ];
  const filePath = path.join(projDir, `${sid}.jsonl`);
  fs.writeFileSync(filePath, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  if (archived) fs.writeFileSync(`${filePath}.archived`, '');
  if (automation) fs.writeFileSync(`${filePath}${readerMod.AUTOMATION_MARKER_SUFFIX}`, '');
  return filePath;
}

async function pickFreePort() {
  for (let p = 6960; p <= 6998; p += 1) {
    const ok = await new Promise((resolve) => {
      const s = net.createServer().once('error', () => resolve(false)).once('listening', () => s.close(() => resolve(true))).listen(p, '127.0.0.1');
    });
    if (ok) return p;
  }
  throw new Error('6960-6998 无可用端口');
}

try {
  console.log('=== [r302-unit] 后端纯函数、安全防护与路由隔离测试 ===');

  await check('1. isValidProjectHash 256/257 边界、路径字符与保留键校验', async () => {
    assert.equal(prefsMod.isValidProjectHash('a'.repeat(256)), true);
    assert.equal(prefsMod.isValidProjectHash('a'.repeat(257)), false);
    for (const bad of ['', null, 123, '__proto__', 'constructor', 'prototype', '../etc', 'a/b', 'a\\b', 'a\0b']) {
      assert.equal(prefsMod.isValidProjectHash(bad), false, `应拒绝 ${String(bad)}`);
    }
  });

  await check('2. hasPrototypePollution 覆盖普通对象、嵌套键、数组元素与循环引用', async () => {
    assert.equal(prefsMod.hasPrototypePollution({ kind: 'project', id: 'p1', tags: ['ok'] }), false);
    assert.equal(prefsMod.hasPrototypePollution(JSON.parse('{"__proto__":{"x":1}}')), true);
    assert.equal(prefsMod.hasPrototypePollution({ a: { constructor: { prototype: {} } } }), true);
    assert.equal(prefsMod.hasPrototypePollution({ projectOrder: ['p1', '__proto__'] }), true);
    assert.equal(prefsMod.hasPrototypePollution({ projectOrder: ['constructor'] }), true);
    assert.equal(prefsMod.hasPrototypePollution({ projectOrder: ['prototype'] }), true);
    const cyc = { a: 1 };
    cyc.self = cyc;
    assert.equal(prefsMod.hasPrototypePollution(cyc), false);
  });

  await check('3. normalizeSessionProjects 使用 Object.create(null) 并过滤危险/非法/孤立键', async () => {
    const validSid = crypto.randomUUID();
    const orphanSid = crypto.randomUUID();
    const raw = JSON.parse(`{"${validSid}":"proj-a","${orphanSid}":"proj-b","bad-id":"proj-a","__proto__":"proj-a"}`);
    const badHashSid = crypto.randomUUID();
    raw[badHashSid] = '../escape';
    const norm = prefsMod.normalizeSessionProjects(raw, new Set([validSid, badHashSid]));
    assert.equal(Object.getPrototypeOf(norm), null, '返回无原型字典');
    assert.equal(norm[validSid], 'proj-a');
    assert.equal(Object.hasOwn(norm, orphanSid), false, '剔除不在 sessions 内的孤立键');
    assert.equal(Object.hasOwn(norm, badHashSid), false, '剔除非合法 hash');
    assert.equal(Object.hasOwn(norm, 'bad-id'), false, '剔除非 UUID 键');
  });

  await check('4. isPathInsideDir 跨平台路径边界（POSIX 与 Win32 大小写/跨盘）', async () => {
    assert.equal(readerMod.isPathInsideDir('/root/sub/a.jsonl', '/root', { platform: 'darwin' }), true);
    assert.equal(readerMod.isPathInsideDir('/root/..file', '/root', { platform: 'darwin' }), true);
    assert.equal(readerMod.isPathInsideDir('/root', '/root', { platform: 'darwin' }), false);
    assert.equal(readerMod.isPathInsideDir('/root/../etc/passwd', '/root', { platform: 'darwin' }), false);
    assert.equal(readerMod.isPathInsideDir('C:\\Users\\Me\\.claude\\projects\\P1\\a.jsonl', 'c:\\users\\me\\.claude\\projects', { platform: 'win32' }), true);
    assert.equal(readerMod.isPathInsideDir('D:\\other\\a.jsonl', 'C:\\Users\\Me', { platform: 'win32' }), false);
  });

  await check('5. 双层 lstat 拒绝目录/文件软链、失效索引回落、定向刷新与 EACCES 透传', async () => {
    const projA = path.join(PROJECTS_DIR, 'proj-a');
    const projB = path.join(PROJECTS_DIR, 'proj-b');
    const projDenied = path.join(PROJECTS_DIR, 'proj-denied');
    const outsideDir = path.join(TMP, 'outside-dir');
    fs.mkdirSync(projA, { recursive: true });
    fs.mkdirSync(projB, { recursive: true });
    fs.mkdirSync(projDenied, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const sidA = crypto.randomUUID();
    const sidB = crypto.randomUUID();
    const sidSymFile = crypto.randomUUID();
    const sidSymDir = crypto.randomUUID();
    const sidDenied = crypto.randomUUID();

    seedJsonl(projA, sidA, { cwd: '/ws/a', prompt: 'A prompt', automation: true });
    seedJsonl(projB, sidB, { cwd: '/ws/b', prompt: 'B prompt', archived: true });
    seedJsonl(projDenied, sidDenied, { cwd: '/ws/denied', prompt: 'Denied prompt' });
    const extFile = seedJsonl(outsideDir, sidSymFile, { cwd: '/ws/ext', prompt: 'Secret' });
    seedJsonl(outsideDir, sidSymDir, { cwd: '/ws/extdir', prompt: 'Secret dir' });

    fs.symlinkSync(extFile, path.join(projA, `${sidSymFile}.jsonl`));
    fs.symlinkSync(outsideDir, path.join(PROJECTS_DIR, 'proj-symlink'));

    fs.chmodSync(projDenied, 0o000);
    try {
      const map = Object.create(null);
      map[sidB] = 'stale-hash'; // 故意给错索引验证回落
      map[sidSymFile] = 'proj-a';
      map[sidDenied] = 'proj-denied';
      map[sidSymDir] = 'proj-symlink';
      const items = await readerMod.resolvePinnedSessionItems(
        [sidA, sidB, sidSymFile, sidSymDir, sidDenied],
        map,
        { projectsDir: PROJECTS_DIR },
      );
      const byId = new Map(items.map((x) => [x.sessionId, x]));
      assert.equal(byId.get(sidA)?.projectHash, 'proj-a');
      assert.equal(byId.get(sidA)?.isAutomation, true);
      assert.equal('filePath' in (byId.get(sidA) || {}), false, '不得泄露 filePath');
      assert.equal(byId.get(sidB)?.projectHash, 'proj-b', '失效索引应回落定位到 proj-b');
      assert.equal(byId.get(sidB)?.archived, true);
      assert.equal(byId.has(sidSymFile), false, '文件级 symlink 必须拒绝');
      assert.equal(byId.has(sidSymDir), false, '目录级 symlink 必须拒绝');
      assert.deepEqual(byId.get(sidDenied), { sessionId: sidDenied, projectHash: 'proj-denied', accessDenied: true });

      // 定向刷新 proj-b：即使 sessionProjects 为空也能准确定位
      const scoped = await readerMod.resolvePinnedSessionItems([sidA, sidB], Object.create(null), {
        projectsDir: PROJECTS_DIR,
        projectHash: 'proj-b',
      });
      assert.deepEqual(scoped.map((x) => x.sessionId), [sidB]);
    } finally {
      fs.chmodSync(projDenied, 0o755);
    }
  });

  await check('6. ensureAutomationMarker O_EXCL 防软链 TOCTOU 与幂等性', async () => {
    const pDir = path.join(PROJECTS_DIR, 'proj-auto-mark');
    fs.mkdirSync(pDir, { recursive: true });
    const sid = crypto.randomUUID();
    const jsonl = seedJsonl(pDir, sid, { cwd: '/ws/auto', prompt: 'auto run' });
    const ctx = { run: { projectHash: 'proj-auto-mark' }, effectiveCwd: '/ws/auto' };
    assert.equal(await autoRunnerMod.ensureAutomationMarker(ctx, sid), true);
    const markerPath = `${jsonl}${readerMod.AUTOMATION_MARKER_SUFFIX}`;
    const st = fs.lstatSync(markerPath);
    assert.equal(st.isFile(), true);
    assert.equal(st.size, 0, '标记文件须为 0 字节');
    assert.equal(await autoRunnerMod.ensureAutomationMarker(ctx, sid), true, '二次调用幂等');

    // 预置软链标记应被拒绝
    const sid2 = crypto.randomUUID();
    const jsonl2 = seedJsonl(pDir, sid2, { cwd: '/ws/auto', prompt: 'auto run 2' });
    const targetOutside = path.join(TMP, 'victim.txt');
    fs.writeFileSync(targetOutside, 'untouched');
    fs.symlinkSync(targetOutside, `${jsonl2}${readerMod.AUTOMATION_MARKER_SUFFIX}`);
    assert.equal(await autoRunnerMod.ensureAutomationMarker({ run: { projectHash: 'proj-auto-mark' } }, sid2), false);
    assert.equal(fs.readFileSync(targetOutside, 'utf8'), 'untouched');
  });

  await check('7. getKnownAutomationSessionIds 零建文件、缓存、8 MiB 护栏、损坏降级与删除清理', async () => {
    assert.equal((await autoStoreMod.getKnownAutomationSessionIds()).size, 0);
    assert.equal(fs.existsSync(autoStoreMod.tasksFilePath()), false, '无文件时不得新建 automations.json');
    assert.equal(fs.existsSync(autoStoreMod.runsFilePath()), false, '无文件时不得新建 automation-runs.json');

    const autoSid1 = crypto.randomUUID();
    const autoSid2 = crypto.randomUUID();
    fs.writeFileSync(autoStoreMod.tasksFilePath(), JSON.stringify({ version: 1, settings: { maxConcurrentRuns: 2 }, tasks: [{ id: 't1', lastSessionId: autoSid1 }] }));
    fs.writeFileSync(autoStoreMod.runsFilePath(), JSON.stringify({ version: 1, runs: [{ id: 'r1', sessionId: autoSid2 }] }));
    const known = await autoStoreMod.getKnownAutomationSessionIds();
    assert.equal(known.has(autoSid1.toLowerCase()), true);
    assert.equal(known.has(autoSid2.toLowerCase()), true);

    await autoStoreMod.forgetDeletedAutomationSession(autoSid2);
    const knownAfter = await autoStoreMod.getKnownAutomationSessionIds();
    assert.equal(knownAfter.has(autoSid2.toLowerCase()), false, '删除会话后关联应清除');
    assert.equal(knownAfter.has(autoSid1.toLowerCase()), true);

    // 坏 JSON 降级不崩
    fs.writeFileSync(autoStoreMod.runsFilePath(), '{corrupt');
    const knownCorrupt = await autoStoreMod.getKnownAutomationSessionIds();
    assert.equal(knownCorrupt.has(autoSid1.toLowerCase()), true);
  });

  await check('8. Express 路由集成：100 上限幽灵清理、pinnedRevision 写后自增、重复 query 400', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api', prefsMod.default);
    const port = await pickFreePort();
    const srv = await new Promise((r) => { const s = app.listen(port, '127.0.0.1', () => r(s)); });
    const req = async (method, p, body) => {
      const r = await fetch(`http://127.0.0.1:${port}/api${p}`, {
        method,
        headers: body !== undefined ? { 'content-type': 'application/json' } : {},
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: r.status, json: await r.json().catch(() => null) };
    };
    try {
      const dupQ = await req('GET', '/prefs/pinned?includeMeta=1&projectHash=a&projectHash=b');
      assert.equal(dupQ.status, 400, '重复 projectHash 数组参数必须 400');

      const revBefore = prefsMod.getPinnedRevision();
      const limProj = path.join(PROJECTS_DIR, 'proj-lim');
      fs.mkdirSync(limProj, { recursive: true });
      const sids = Array.from({ length: 100 }, () => {
        const s = crypto.randomUUID();
        seedJsonl(limProj, s, { cwd: '/ws/lim', prompt: 'lim' });
        return s;
      });
      const ghost = crypto.randomUUID();
      for (let i = 0; i < 99; i += 1) {
        assert.equal((await req('PUT', '/prefs/pinned', { kind: 'session', id: sids[i], pinned: true, projectHash: 'proj-lim' })).status, 200);
      }
      assert.equal((await req('PUT', '/prefs/pinned', { kind: 'session', id: ghost, pinned: true, projectHash: 'proj-lim' })).status, 200);
      assert.ok(prefsMod.getPinnedRevision() > revBefore, '写盘后 pinnedRevision 应递增');

      // 第 100 个真实会话进来应清理 ghost 后成功
      const rClean = await req('PUT', '/prefs/pinned', { kind: 'session', id: sids[99], pinned: true, projectHash: 'proj-lim' });
      assert.equal(rClean.status, 200);
      assert.equal(rClean.json.sessions.includes(ghost), false);

      // 满 100 个真实会话后再加第 101 个应 400 PINNED_LIMIT_EXCEEDED
      const extra = crypto.randomUUID();
      seedJsonl(limProj, extra, { cwd: '/ws/lim', prompt: 'extra' });
      const rFull = await req('PUT', '/prefs/pinned', { kind: 'session', id: extra, pinned: true, projectHash: 'proj-lim' });
      assert.equal(rFull.status, 400);
      assert.equal(rFull.json?.code, 'PINNED_LIMIT_EXCEEDED');
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });

  console.log('=== [r302-unit] 前端纯函数、状态层与「更多」降噪测试 ===');

  await check('9. completionTracker 记忆 projectHash、undefined 不覆盖、forget 同步清理', async () => {
    let changes = 0;
    const tracker = dotsMod.createCompletionTracker(() => { changes += 1; });
    tracker.observe('s1', true, false, 'hash-1');
    tracker.observe('s1', false, false, undefined); // 传 undefined 必须保留 hash-1
    assert.equal(tracker.has('s1'), true);
    assert.deepEqual(tracker.getUnreadSessionEntries(), [{ sessionId: 's1', projectHash: 'hash-1' }]);
    assert.equal(changes, 1);
    tracker.forget('s1');
    assert.deepEqual(tracker.getUnreadSessionEntries(), []);
    assert.equal(tracker.getProjectHash('s1'), null);
  });

  await check('10. sessionRowTooltip 支持 projectName 且缺省向后兼容', async () => {
    assert.equal(
      titleMod.sessionRowTooltip({ projectName: 'my-proj', model: 'claude-sonnet-4-6', messageCount: 5 }),
      'my-proj · claude-sonnet-4-6 · 5 条消息',
    );
    assert.equal(
      titleMod.sessionRowTooltip({ model: 'claude-sonnet-4-6', messageCount: 5 }),
      'claude-sonnet-4-6 · 5 条消息',
    );
  });

  await check('11. SIDEBAR_FILTER_DEFS / filterSessionsByCriteria / filterProjectsByCriteria / composePinnedEntries / collectVisibleSessionKeys', async () => {
    const now = Date.parse('2026-12-23T12:00:00Z');
    const iso = (daysAgo) => new Date(now - daysAgo * 86_400_000).toISOString();

    assert.deepEqual(
      panelMod.getActiveFilterTags({ timeRange: 'today', statusFilter: 'attention', archivedOnly: true }).map((t) => t.label),
      ['今天', '待处理 / 未读', '仅看已归档'],
    );
    assert.deepEqual(panelMod.getActiveFilterTags(panelMod.DEFAULT_SIDEBAR_FILTERS), []);

    const sessions = [
      { sessionId: 's-today', projectHash: 'p1', lastActivity: iso(0.1), archived: false, isAutomation: false },
      { sessionId: 's-auto', projectHash: 'p1', lastActivity: iso(0.1), archived: false, isAutomation: true },
      { sessionId: 's-10d', projectHash: 'p1', lastActivity: iso(10), archived: false, isAutomation: false },
      { sessionId: 's-arch', projectHash: 'p1', lastActivity: iso(0.2), archived: true, isAutomation: false },
      { sessionId: 's-denied', projectHash: 'p2', accessDenied: true },
    ];
    const fToday = panelMod.filterSessionsByCriteria(sessions, {
      filters: { timeRange: 'today', statusFilter: 'all', archivedOnly: false },
      showAutomationSessions: false,
      nowMs: now,
    });
    assert.deepEqual(fToday.map((s) => s.sessionId), ['s-today', 's-denied'], '受限项豁免筛选，自动化关闭隐藏，10天前与归档排除');

    const projects = [
      { hash: 'p-fold-arch', path: '/ws/a', archivedCount: 2, lastActivity: iso(0.5) },
      { hash: 'p-fold-zero', path: '/ws/b', archivedCount: 0, lastActivity: iso(0.5) },
      { hash: 'p-fold-att', path: '/ws/c', archivedCount: 0, lastActivity: iso(20) },
      { hash: 'p-exp-zero', path: '/ws/d', archivedCount: 0, lastActivity: iso(0.1) },
      { hash: 'p-wt', path: '/ws/repo-worktrees/w1', isWorktree: true, archivedCount: 0, lastActivity: iso(0.1) },
    ];

    // 未加载项目仅看已归档预裁
    const archProjs = panelMod.filterProjectsByCriteria(projects, {
      filters: { timeRange: 'all', statusFilter: 'all', archivedOnly: true },
      sessionsByProject: { 'p-exp-zero': [] },
      expandedHashes: new Set(['p-exp-zero']),
      nowMs: now,
    });
    assert.deepEqual(archProjs.map((p) => p.hash), ['p-fold-arch', 'p-exp-zero'], '仅保留有归档的未加载项目与已展开防蒸发项目');

    // 未加载折叠项目多源 attention 反查（pendingPermissions.cwd / unreadEntries.projectHash）
    const attProjs = panelMod.filterProjectsByCriteria(projects, {
      filters: { timeRange: 'all', statusFilter: 'attention', archivedOnly: false },
      pendingPermissions: [{ id: 'perm1', sessionId: 'u-x', cwd: '/ws/c/' }],
      unreadEntries: [{ sessionId: 'u-y', projectHash: 'p-fold-zero' }],
      nowMs: now,
    });
    assert.deepEqual(attProjs.map((p) => p.hash), ['p-fold-zero', 'p-fold-att']);

    // composePinnedEntries: 置顶 Worktree 豁免关闭 WT，baseCount/visibleCount 准确，hidden 剔除
    const pinnedRes = panelMod.composePinnedEntries({
      projects,
      pinnedProjects: ['p-wt', 'p-fold-zero'],
      pinnedSessions: ['s-today', 's-10d', 's-denied'],
      pinnedSessionMeta: {
        's-today': sessions[0],
        's-10d': sessions[2],
        's-denied': sessions[4],
      },
      hidden: new Set(['p-fold-zero']),
      filters: { timeRange: 'today', statusFilter: 'all', archivedOnly: false },
      nowMs: now,
    });
    assert.equal(pinnedRes.baseCount, 4, 'baseCount = p-wt(1) + 3 有效会话 = 4（p-fold-zero 被隐藏不计）');
    assert.equal(pinnedRes.visibleCount, 3, 's-10d 被今天筛掉 → visibleCount = 3');
    assert.deepEqual(pinnedRes.projects.map((p) => p.hash), ['p-wt']);

    // 三区去重 collectVisibleSessionKeys
    const dedup = panelMod.collectVisibleSessionKeys({
      pinnedProjectSessions: [{ sessionId: 's1', projectHash: 'p1' }, { sessionId: 's2', projectHash: 'p1', draft: true }],
      pinnedSessions: [{ sessionId: 's1', projectHash: 'p1' }, { sessionId: 's-d', projectHash: 'p2', accessDenied: true }],
      mainSessions: [{ sessionId: 's1', projectHash: 'p1' }, { sessionId: 's3', projectHash: 'p1' }],
      pendingIds: new Set(['s3']),
    });
    assert.deepEqual(dedup.keys, ['p1::s1']);

    // flattenSessionRows 支持 { showArchived: true }
    const flatArch = panelMod.flattenSessionRows({ p1: sessions }, null, null, { showArchived: true });
    assert.deepEqual(flatArch.map((s) => s.sessionId), ['s-arch']);
  });

  await check('12. esbuild 真实打包验证 resolveHiddenAttentionStatus 降噪与 sessionStore 状态回滚/并发定向水合', async () => {
    let esbuild;
    try {
      esbuild = requireCjs(path.join(CLIENT_DIR, 'node_modules/esbuild'));
    } catch {
      console.log('    ! 跳过 esbuild 打包子段（未找到 client/node_modules/esbuild）');
      return;
    }

    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r302-fe-'));
    try {
      const entry = path.join(work, 'entry.jsx');
      writeEntry(entry);
      await esbuild.build({
        entryPoints: [entry],
        bundle: true,
        format: 'cjs',
        platform: 'node',
        outfile: path.join(work, 'bundle.cjs'),
        jsx: 'automatic',
        nodePaths: [path.join(CLIENT_DIR, 'node_modules')],
        logLevel: 'silent',
        loader: { '.js': 'jsx', '.css': 'empty', '.svg': 'empty', '.png': 'empty' },
      });

      const ls = new Map();
      globalThis.localStorage = {
        getItem: (k) => (ls.has(k) ? ls.get(k) : null),
        setItem: (k, v) => ls.set(k, String(v)),
        removeItem: (k) => ls.delete(k),
      };
      globalThis.window = globalThis;
      if (!globalThis.addEventListener) globalThis.addEventListener = () => {};
      if (!globalThis.matchMedia) globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });

      const mod = requireCjs(path.join(work, 'bundle.cjs'));

      // 12a. resolveHiddenAttentionStatus 降噪与多提醒拼接/兜底
      assert.equal(mod.resolveHiddenAttentionStatus(['processes'], { processes: { kind: 'running', title: '2 个进程' } }), null, 'processes running 不打点');
      assert.equal(mod.resolveHiddenAttentionStatus(['automations'], { automations: { kind: 'running', title: '1 个自动化运行中' } }), null, 'automations running 不打点');
      assert.deepEqual(
        mod.resolveHiddenAttentionStatus(['monitor', 'automations'], {
          monitor: { kind: 'attention', title: '1 项待审批授权' },
          automations: { kind: 'attention', title: '2 条未读自动化' },
        }),
        { kind: 'attention', title: '1 项待审批授权 · 2 条未读自动化' },
      );
      assert.deepEqual(
        mod.resolveHiddenAttentionStatus(['monitor', 'automations'], {
          monitor: { kind: 'attention', title: '' },
          automations: { kind: 'attention', title: '   ' },
        }),
        { kind: 'attention', title: '有待处理提醒' },
      );

      // 12b. sessionStore: togglePinSession 失败回滚 & hydratePinned 跨项目并发不吞噬 & patch/removePinnedSessionMeta
      const realFetch = globalThis.fetch;
      try {
        let mode = 'fail-pin';
        let resolveA;
        const waitA = new Promise((r) => { resolveA = r; });
        globalThis.fetch = async (url, init = {}) => {
          if (mode === 'fail-pin' && url === '/api/prefs/pinned' && init.method === 'PUT') {
            return { ok: false, status: 400, json: async () => ({ error: '置顶数量已达上限（最多 100 项）', code: 'PINNED_LIMIT_EXCEEDED' }) };
          }
          if (mode === 'concurrent-scoped' && url.includes('projectHash=projA')) {
            await waitA;
            return { ok: true, status: 200, json: async () => ({ projects: [], sessions: ['sa', 'sb'], sessionItems: [{ sessionId: 'sa', projectHash: 'projA', firstPrompt: 'A' }] }) };
          }
          if (mode === 'concurrent-scoped' && url.includes('projectHash=projB')) {
            return { ok: true, status: 200, json: async () => ({ projects: [], sessions: ['sa', 'sb'], sessionItems: [{ sessionId: 'sb', projectHash: 'projB', firstPrompt: 'B' }] }) };
          }
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        };

        const st = mod.useStore;
        st.setState({ pinnedSessions: [], pinnedSessionMeta: {} });
        const failRes = await st.getState().togglePinSession({ sessionId: 's-fail', projectHash: 'p1', firstPrompt: 'x' });
        assert.equal(failRes.ok, false);
        assert.equal(failRes.code, 'PINNED_LIMIT_EXCEEDED');
        assert.deepEqual(st.getState().pinnedSessions, [], '失败后 pinnedSessions 必须回滚');
        assert.deepEqual(st.getState().pinnedSessionMeta, {}, '失败后 pinnedSessionMeta 必须回滚');

        // 并发定向刷新 projA 与 projB 互不吞噬
        mode = 'concurrent-scoped';
        const pA = st.getState().hydratePinned({ includeMeta: true, projectHash: 'projA' });
        const pB = st.getState().hydratePinned({ includeMeta: true, projectHash: 'projB' });
        await pB;
        resolveA();
        await pA;
        assert.equal(st.getState().pinnedSessionMeta.sa?.firstPrompt, 'A', 'projA 响应不得被 projB 吞噬');
        assert.equal(st.getState().pinnedSessionMeta.sb?.firstPrompt, 'B', 'projB 响应应同时保留');

        st.getState().patchPinnedSessionMeta('sa', { archived: true });
        assert.equal(st.getState().pinnedSessionMeta.sa?.archived, true);
        st.getState().removePinnedSessionMeta(['sa']);
        assert.equal('sa' in st.getState().pinnedSessionMeta, false);
      } finally {
        globalThis.fetch = realFetch;
      }
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  });

  console.log(`\ncheck-r302-sidebar-pin-filter: ${passed} passed, 0 failed`);
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

function writeEntry(entryPath) {
  const src = (p) => JSON.stringify(path.join(CLIENT_DIR, 'src', p));
  fs.writeFileSync(entryPath, [
    `export { resolveHiddenAttentionStatus } from ${src('components/SidebarQuickPanels.jsx')};`,
    `export { useStore } from ${src('stores/sessionStore.js')};`,
  ].join('\n'));
}
