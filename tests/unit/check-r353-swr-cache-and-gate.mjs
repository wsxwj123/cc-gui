#!/usr/bin/env node
// r353 W3 白盒单测：
//   1. server/utils/memory-swr.js（LRU maxEntries、force 代际防脏写、并发 force 合并、invalidate 清冷却、预热摘槽）
//   2. server/utils/public-disk-cache.js（白名单、双向 4MiB、软链防护、schemaVersion、32 文件淘汰与 .tmp 清扫）
//   3. server/services/local-only-gate.js（路径规范化、hasAnyQueryParam、生图双前缀全方法、归档/市场/进程等 403 LOCAL_ONLY）
//   4. server/routes/processes.js（Unix ps axww 长路径与空命令解析 + Windows CIM 映射）
//   5. server/routes/mcp.js（sanitizeAvailablePluginsForDisk 剥 installed 与非官方市场）
//   6. client/src/utils/swrCache.js（零 Web Storage、maxEntries=128、订阅隔离 abort、force 代际、useStore 作用域自动同步）
// Run: node tests/unit/check-r353-swr-cache-and-gate.mjs

import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createMemorySwr } from '../../server/utils/memory-swr.js';
import {
  MAX_DISK_CACHE_BYTES,
  deletePublicDiskCache,
  prunePublicDiskCache,
  publicDiskCacheFileName,
  readPublicDiskCache,
  writePublicDiskCache,
} from '../../server/utils/public-disk-cache.js';
import {
  evaluateManagedTunnelPolicy,
  hasAnyQueryParam,
  isTunnelRestrictedLocalOnly,
  normalizeGatePath,
} from '../../server/services/local-only-gate.js';
import { mapWinProcessRow, parsePsSnapshotLine } from '../../server/routes/processes.js';
import { sanitizeAvailablePluginsForDisk } from '../../server/routes/mcp.js';
import {
  clearSwrCache,
  createSwrCache,
  deriveScopeFromState,
  fetchSwr,
  getSwrScope,
  peekSwr,
  setSwrValue,
} from '../../client/src/utils/swrCache.js';
import { useStore } from '../../client/src/stores/sessionStore.js';

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
let passed = 0;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

console.log('r353 W3 memory-swr / public-disk-cache / local-only-gate / processes / swrCache 白盒单测');

// ── 1. memory-swr.js ─────────────────────────────────────────────────────────
await test('1.1 memory-swr: force 递增 epoch 淘汰慢普通请求，并发 force 合并，冷读复用活跃 forceInflight', async () => {
  let fakeNow = 1_000_000;
  const swr = createMemorySwr({ ttlMs: 10_000, maxEntries: 16, failCooldownMs: 60_000, now: () => fakeNow });

  const dNormal = deferred();
  const dForce = deferred();
  let normalCalls = 0;
  let forceCalls = 0;

  const pNormal = swr.get('k1', async () => {
    normalCalls += 1;
    return dNormal.promise;
  });

  // 并发发起两次 force，应只启动一次 force fetcher 并合并等待
  const pForce1 = swr.get('k1', async () => {
    forceCalls += 1;
    return dForce.promise;
  }, { force: true });
  const pForce2 = swr.get('k1', async () => {
    forceCalls += 1;
    return 'should-not-run';
  }, { force: true });
  // 活跃 forceInflight 期间冷读普通请求应直接复用该 forceInflight
  const pCold = swr.get('k1', async () => {
    normalCalls += 1;
    return 'should-not-run-cold';
  });

  assert.equal(normalCalls, 1);
  assert.equal(forceCalls, 1);

  dForce.resolve('fresh-force');
  assert.equal((await pForce1).value, 'fresh-force');
  assert.equal((await pForce2).value, 'fresh-force');
  assert.equal((await pCold).value, 'fresh-force');

  // 旧普通请求 P1 晚到，绝不得覆盖强刷写入的缓存
  dNormal.resolve('stale-normal');
  await pNormal;
  assert.equal(swr.peek('k1')?.value, 'fresh-force');
});

await test('1.2 memory-swr: LRU maxEntries 优先淘汰空闲条目，全忙短暂超限 settle 后回收', async () => {
  let fakeNow = 1_000;
  const swr = createMemorySwr({ ttlMs: 60_000, maxEntries: 2, now: () => fakeNow });

  await swr.get('a', async () => 'A');
  await swr.get('b', async () => 'B');
  // 读命中 a，使其比 b 更新
  assert.equal(swr.peek('a')?.value, 'A');
  await swr.get('c', async () => 'C');
  assert.equal(swr.size(), 2);
  assert.equal(swr.peek('b'), null, '最旧空闲条目 b 应被淘汰');
  assert.equal(swr.peek('a')?.value, 'A');
  assert.equal(swr.peek('c')?.value, 'C');

  // 全忙短暂超限并在 settle 后回收
  const d1 = deferred();
  const d2 = deferred();
  const d3 = deferred();
  swr.invalidate();
  const p1 = swr.get('x1', () => d1.promise);
  const p2 = swr.get('x2', () => d2.promise);
  const p3 = swr.get('x3', () => d3.promise);
  assert.equal(swr.size(), 3, '全忙允许短暂超限');
  d1.resolve(1);
  d2.resolve(2);
  d3.resolve(3);
  await Promise.all([p1, p2, p3]);
  assert.equal(swr.size(), 2, '全部 settle 后回收至 maxEntries');
});

await test('1.3 memory-swr: stale 后台刷新失败冷却 60s，invalidate 同步清缓存与冷却', async () => {
  let fakeNow = 10_000;
  const swr = createMemorySwr({ ttlMs: 5_000, maxEntries: 8, failCooldownMs: 60_000, now: () => fakeNow });
  await swr.get('k', async () => 'v1');

  fakeNow += 6_000; // 过期
  let bgCalls = 0;
  const r1 = await swr.get('k', async () => {
    bgCalls += 1;
    throw new Error('upstream down');
  });
  assert.equal(r1.value, 'v1');
  assert.equal(r1.stale, true);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(bgCalls, 1);

  // 冷却期内再次读 stale，不应再次触发后台刷新
  fakeNow += 10_000;
  const r2 = await swr.get('k', async () => {
    bgCalls += 1;
    return 'v2';
  });
  assert.equal(r2.value, 'v1');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(bgCalls, 1, '失败冷却期内不得重复后台刷新');

  // invalidate 同步清空缓存值与冷却
  swr.invalidate('k');
  assert.equal(swr.peek('k'), null);
  const r3 = await swr.get('k', async () => 'v3');
  assert.equal(r3.value, 'v3');
});

await test('1.4 memory-swr: warmup 超时摘槽（无订阅者 abort 且禁写缓存/冷却；有用户合流仅解耦等待不 abort）', async () => {
  const swr = createMemorySwr({ ttlMs: 60_000, maxEntries: 8, failCooldownMs: 60_000 });

  // Case A: 无用户订阅者，超时摘槽 + abort，晚到结果不得回写
  let abortedA = false;
  const dA = deferred();
  const resA = await swr.warmup('wa', ({ signal }) => {
    signal.addEventListener('abort', () => { abortedA = true; });
    return dA.promise;
  }, { timeoutMs: 25 });
  assert.equal(resA.status, 'detached');
  assert.equal(abortedA, true);
  dA.resolve('late-warmup');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(swr.peek('wa'), null, '已摘槽预热任务绝不得写回缓存');
  assert.equal(swr._inspect('wa')?.failCooldownUntil || 0, 0, '已摘槽任务不得写冷却');

  // Case B: 有真实用户合流，到点仅解除等待绝不 abort
  let abortedB = false;
  const dB = deferred();
  const pWarm = swr.warmup('wb', ({ signal }) => {
    signal.addEventListener('abort', () => { abortedB = true; });
    return dB.promise;
  }, { timeoutMs: 30 });
  const pUser = swr.get('wb', async () => 'should-not-duplicate');
  const resB = await pWarm;
  assert.equal(resB.status, 'handed-off');
  assert.equal(abortedB, false, '有用户合流时绝不得 abort 底层预热任务');
  dB.resolve('ok-B');
  assert.equal((await pUser).value, 'ok-B');
  assert.equal(swr.peek('wb')?.value, 'ok-B');
});

// ── 2. public-disk-cache.js ──────────────────────────────────────────────────
await test('2. public-disk-cache: 白名单、schemaVersion、双向 4MiB、软链防护、32 文件淘汰与 .tmp 清扫', async () => {
  const work = mkdtempSync(join(tmpdir(), 'r353-disk-cache-'));
  try {
    const cacheDir = join(work, 'cache');

    // 非白名单命名空间一律拒绝
    assert.equal(await writePublicDiskCache('private-secrets', 'k', { a: 1 }, { baseDir: cacheDir }), false);
    assert.equal(await readPublicDiskCache('private-secrets', 'k', { baseDir: cacheDir }), null);

    // 正常写入与回读 + schemaVersion 严格匹配
    const wrote = await writePublicDiskCache('mcp-registry-home', 'home', { items: [{ id: 'demo' }], nextCursor: '' }, {
      schemaVersion: 1,
      baseDir: cacheDir,
    });
    assert.equal(wrote, true);
    const snap = await readPublicDiskCache('mcp-registry-home', 'home', { schemaVersion: 1, baseDir: cacheDir });
    assert.deepEqual(snap?.data, { items: [{ id: 'demo' }], nextCursor: '' });
    assert.equal(await readPublicDiskCache('mcp-registry-home', 'home', { schemaVersion: 2, baseDir: cacheDir }), null);

    // 写前超 4 MiB 硬拒绝
    const huge = 'x'.repeat(MAX_DISK_CACHE_BYTES + 1024);
    assert.equal(await writePublicDiskCache('skills-repos', 'huge', { blob: huge }, { baseDir: cacheDir }), false);

    // 读时超 4 MiB 硬拒绝
    const overPath = join(cacheDir, publicDiskCacheFileName('skills-repos', 'over-read'));
    writeFileSync(overPath, JSON.stringify({ schemaVersion: 1, namespace: 'skills-repos', savedAt: Date.now(), data: { s: 'y'.repeat(MAX_DISK_CACHE_BYTES + 100) } }));
    assert.equal(await readPublicDiskCache('skills-repos', 'over-read', { baseDir: cacheDir }), null);

    // 软链文件拒绝读取，软链目录拒绝写入
    const secretFile = join(work, 'secret.json');
    writeFileSync(secretFile, JSON.stringify({ schemaVersion: 1, namespace: 'skills-repos', savedAt: Date.now(), data: { leak: true } }));
    const symTarget = join(cacheDir, publicDiskCacheFileName('skills-repos', 'symlink-file'));
    symlinkSync(secretFile, symTarget);
    assert.equal(await readPublicDiskCache('skills-repos', 'symlink-file', { baseDir: cacheDir }), null, '文件符号链接必须拒读');
    assert.equal(await writePublicDiskCache('skills-repos', 'symlink-file', { ok: true }, { baseDir: cacheDir }), false, '目标为符号链接必须拒写');

    const symDir = join(work, 'sym-cache-dir');
    symlinkSync(cacheDir, symDir);
    assert.equal(await writePublicDiskCache('skills-repos', 'k1', { ok: true }, { baseDir: symDir }), false, '缓存目录为符号链接必须拒写');
    assert.equal(await readPublicDiskCache('mcp-registry-home', 'home', { baseDir: symDir }), null, '缓存目录为符号链接必须拒读');

    // 父目录（如 ~/.claude-gui）为符号链接时同样拒读/拒写
    const realParent = join(work, 'real-parent');
    mkdirSync(realParent, { recursive: true, mode: 0o700 });
    const symParent = join(work, 'sym-parent');
    symlinkSync(realParent, symParent);
    const childUnderSymParent = join(symParent, 'cache');
    assert.equal(await writePublicDiskCache('skills-repos', 'k-parent', { ok: true }, { baseDir: childUnderSymParent }), false, '父目录为符号链接必须拒写');
    assert.equal(await readPublicDiskCache('skills-repos', 'k-parent', { baseDir: childUnderSymParent }), null, '父目录为符号链接必须拒读');

    // 32 文件按最旧 mtime 淘汰 + >5min .tmp-* 清扫（且跳过软链）
    const pruneDir = join(work, 'prune-cache');
    mkdirSync(pruneDir, { recursive: true, mode: 0o700 });
    const nowMs = Date.now();
    for (let i = 0; i < 35; i += 1) {
      const f = join(pruneDir, `skills-repos-${String(i).padStart(4, '0')}.json`);
      writeFileSync(f, '{}');
      const mtime = new Date(nowMs - (40 - i) * 1000);
      utimesSync(f, mtime, mtime);
    }
    const oldTmp = join(pruneDir, '.tmp-old-orphan');
    writeFileSync(oldTmp, 'partial');
    utimesSync(oldTmp, new Date(nowMs - 10 * 60 * 1000), new Date(nowMs - 10 * 60 * 1000));
    const freshTmp = join(pruneDir, '.tmp-fresh-active');
    writeFileSync(freshTmp, 'writing');
    const tmpLink = join(pruneDir, '.tmp-symlink-keep');
    symlinkSync(secretFile, tmpLink);

    const res = await prunePublicDiskCache({ baseDir: pruneDir, maxFiles: 32, now: () => nowMs });
    assert.equal(res.pruned, 3, '应淘汰最旧的 3 个 json 文件');
    assert.equal(res.sweptTmp, 1, '仅清扫超过 5 分钟的普通 .tmp 文件');
    assert.equal(existsSync(oldTmp), false);
    assert.equal(existsSync(freshTmp), true);
    assert.equal(existsSync(secretFile), true, '软链目标文件不得被删除');
    assert.equal(existsSync(join(pruneDir, 'skills-repos-0000.json')), false, '最旧文件应被淘汰');
    assert.equal(existsSync(join(pruneDir, 'skills-repos-0034.json')), true, '最新文件应保留');

    assert.equal(await deletePublicDiskCache('mcp-registry-home', 'home', { baseDir: cacheDir }), true);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

// ── 3. local-only-gate.js ────────────────────────────────────────────────────
await test('3. local-only-gate: 路径规范化、hasAnyQueryParam、生图双前缀全方法与受限端点 403 LOCAL_ONLY', () => {
  assert.equal(normalizeGatePath('//API///Provider-Quota/?force=1'), '/api/provider-quota');
  assert.equal(normalizeGatePath('/api/IMAGE/generate/'), '/api/image/generate');
  assert.equal(normalizeGatePath('/'), '/');

  assert.equal(hasAnyQueryParam({ originalUrl: '/api/provider-quota', query: {} }), false);
  assert.equal(hasAnyQueryParam({ originalUrl: '/api/provider-quota?', query: {} }), false);
  assert.equal(hasAnyQueryParam({ originalUrl: '/api/provider-quota?force=1', query: {} }), true);
  assert.equal(hasAnyQueryParam({ originalUrl: '/api/provider-quota?force[]=1', query: {} }), true);
  assert.equal(hasAnyQueryParam({ originalUrl: '/api/mcp?fresh=', query: {} }), true);
  assert.equal(hasAnyQueryParam({ originalUrl: '/api/about?a', query: {} }), true);
  assert.equal(hasAnyQueryParam({ originalUrl: '/api/about', query: { foo: ['1'] } }), true);

  // 生图双前缀全方法 403 LOCAL_ONLY
  for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
    for (const p of ['/api/image-providers', '/api/IMAGE-PROVIDERS/123/', '/api/image/generate', '/api/image/tasks/1', '/api/IMAGE/history']) {
      for (const prof of ['standard', 'readonly-approve']) {
        const v = evaluateManagedTunnelPolicy(prof, method, p);
        assert.equal(v.allowed, false, `${prof} ${method} ${p} 必须拒绝`);
        assert.equal(v.code, 'LOCAL_ONLY', `${prof} ${method} ${p} 必须返回 LOCAL_ONLY`);
      }
    }
  }

  // 归档/市场/官方技能/环境/进程/本地诊断全量 403 LOCAL_ONLY（含 readonly-approve 不被 /api/sessions 白名单穿透）
  for (const p of [
    '/api/sessions/archived',
    '/api/SESSIONS/archived/',
    '/api/mcp/registry-search',
    '/api/plugins/available',
    '/api/skills/official',
    '/api/env-check',
    '/api/processes',
    '/api/processes/123/kill',
    '/api/diagnostics/local',
  ]) {
    for (const prof of ['standard', 'readonly-approve']) {
      const v = evaluateManagedTunnelPolicy(prof, 'GET', p);
      assert.equal(v.allowed, false, `${prof} GET ${p} 必须拒绝`);
      assert.equal(v.code, 'LOCAL_ONLY', `${prof} GET ${p} 必须返回 LOCAL_ONLY`);
    }
  }
  // 普通会话接口在 readonly-approve 仍正常放行
  assert.equal(evaluateManagedTunnelPolicy('readonly-approve', 'GET', '/api/sessions/abc').allowed, true);

  // provider-quota / mcp / about 默认拒绝任意非空查询参数
  for (const p of ['/api/provider-quota', '/api/mcp', '/api/about']) {
    assert.equal(isTunnelRestrictedLocalOnly('GET', p, { hasQuery: false }), false);
    assert.equal(isTunnelRestrictedLocalOnly('GET', p, { hasQuery: true }), true);
    for (const prof of ['standard', 'readonly-approve']) {
      const vq = evaluateManagedTunnelPolicy(prof, 'GET', p, p, { hasQuery: true });
      assert.equal(vq.allowed, false);
      assert.equal(vq.code, 'LOCAL_ONLY');
    }
  }
  // PUT /api/prefs/home-weather 保持 403 TUNNEL_SCOPE_RESTRICTED
  assert.equal(evaluateManagedTunnelPolicy('standard', 'PUT', '/api/prefs/home-weather').code, 'TUNNEL_SCOPE_RESTRICTED');
});

// ── 4. processes.js ──────────────────────────────────────────────────────────
await test('4. processes: Unix ps axww 含空格长路径与空命令内核线程解析 + Windows CIM 映射', () => {
  const longCmd = '/Users/wsxwj/Desktop/claude/claude gui/node_modules/.bin/claude --resume 12345678-1234-1234-1234-1234567890ab --cwd "/Users/wsxwj/Desktop/claude/claude gui"';
  const parsed = parsePsSnapshotLine(`  42190  1024  12.5  3.4 01:23:45 Tue Dec 29 10:20:30 2026 ${longCmd}`);
  assert.equal(parsed?.pid, 42190);
  assert.equal(parsed?.ppid, 1024);
  assert.equal(parsed?.cpu, '12.5');
  assert.equal(parsed?.mem, '3.4');
  assert.equal(parsed?.elapsed, '01:23:45');
  assert.equal(parsed?.startedAt, 'Tue Dec 29 10:20:30 2026');
  assert.equal(parsed?.command, longCmd);

  const emptyCmd = parsePsSnapshotLine('    1     0   0.0  0.1 10-00:01:02 Mon Dec 19 00:00:00 2026');
  assert.equal(emptyCmd?.pid, 1);
  assert.equal(emptyCmd?.ppid, 0);
  assert.equal(emptyCmd?.command, '');

  const winRow = mapWinProcessRow({
    ProcessId: '9988',
    ParentProcessId: '100',
    CommandLine: 'C:\\Program Files\\Claude Code\\claude.exe --chat',
    CreationDate: '20261229100000',
  }, new Date(2026, 11, 29, 10, 5, 30).getTime());
  assert.equal(winRow?.pid, 9988);
  assert.equal(winRow?.ppid, 100);
  assert.equal(winRow?.cpu, null);
  assert.equal(winRow?.mem, null);
  assert.equal(winRow?.elapsed, '05:30');
  assert.equal(winRow?.command, 'C:\\Program Files\\Claude Code\\claude.exe --chat');
});

// ── 5. sanitizeAvailablePluginsForDisk ───────────────────────────────────────
await test('5. mcp: sanitizeAvailablePluginsForDisk 强制剥离 installed 且仅保留官方市场', () => {
  const clean = sanitizeAvailablePluginsForDisk([
    { pluginId: 'a@claude-plugins-official', name: 'a', description: 'official', marketplace: 'claude-plugins-official', installed: true, installCount: 99 },
    { pluginId: 'b@my-private-mkt', name: 'b', description: 'private', marketplace: 'my-private-mkt', installed: true, installCount: 10 },
  ]);
  assert.equal(clean.length, 1);
  assert.equal(clean[0].name, 'a');
  assert.equal(Object.hasOwn(clean[0], 'installed'), false, '落盘数据严禁含 installed 字段');
});

// ── 6. client/src/utils/swrCache.js ──────────────────────────────────────────
await test('6.1 swrCache: 纯内存零 Web Storage 持久化 + maxEntries=128 LRU + 读命中刷新', async () => {
  const src = readFileSync(join(ROOT, 'client/src/utils/swrCache.js'), 'utf8');
  assert.equal(/localStorage|sessionStorage|indexedDB/i.test(src), false, 'swrCache.js 严禁引用任何 Web Storage/IndexedDB');

  const swr = createSwrCache({ maxEntries: 3 });
  await swr.fetch('k1', async () => 1);
  await swr.fetch('k2', async () => 2);
  await swr.fetch('k3', async () => 3);
  assert.equal(swr.peek('k1')?.data, 1); // 刷新 k1 序
  await swr.fetch('k4', async () => 4);
  assert.equal(swr.size(), 3);
  assert.equal(swr.peek('k2'), null, 'k2 最旧应被淘汰');
  assert.equal(swr.peek('k1')?.data, 1);
});

await test('6.2 swrCache: 每订阅者独立 Promise、refCount 归零才 abort、已 aborted 快速 reject 与 force 代际防脏写', async () => {
  const swr = createSwrCache({ maxEntries: 16 });

  // 已 aborted 的 signal 入口直接 reject 且不计 refCount
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    () => swr.fetch('pre', async () => 'x', { signal: preAborted.signal }),
    (err) => err?.name === 'AbortError',
  );
  assert.equal(swr._inspect('pre'), null);

  // 两订阅者共享同一在途请求：仅 A 取消时底层不 abort，B 正常拿到结果
  const dShared = deferred();
  let underlyingAborted = false;
  const acA = new AbortController();
  const acB = new AbortController();
  const pA = swr.fetch('shared', ({ signal }) => {
    signal.addEventListener('abort', () => { underlyingAborted = true; });
    return dShared.promise;
  }, { signal: acA.signal });
  const pB = swr.fetch('shared', async () => 'dup', { signal: acB.signal });
  assert.equal(swr._inspect('shared')?.refCount, 2);

  acA.abort();
  await assert.rejects(() => pA, (err) => err?.name === 'AbortError');
  assert.equal(underlyingAborted, false, '仍有存活订阅者 B，不得中止底层请求');
  dShared.resolve('ok-shared');
  assert.equal(await pB, 'ok-shared');

  // 所有订阅者都取消时，refCount 归零立即 abort 底层并摘槽
  const dAll = deferred();
  let allAborted = false;
  const ac1 = new AbortController();
  const ac2 = new AbortController();
  const p1 = swr.fetch('abort-all', ({ signal }) => {
    signal.addEventListener('abort', () => { allAborted = true; });
    return dAll.promise;
  }, { signal: ac1.signal });
  const p2 = swr.fetch('abort-all', async () => 'dup', { signal: ac2.signal });
  ac1.abort();
  ac2.abort();
  await assert.rejects(() => p1, (e) => e?.name === 'AbortError');
  await assert.rejects(() => p2, (e) => e?.name === 'AbortError');
  assert.equal(allAborted, true, '全部订阅者退订后应立即中止底层请求');
  assert.equal(swr._inspect('abort-all')?.hasInflight, false);

  // force 递增 epoch 淘汰旧普通请求，且冷读复用活跃 forceInflight
  const dOld = deferred();
  const dNew = deferred();
  let forceRunCount = 0;
  const pOld = swr.fetch('race', () => dOld.promise);
  const pF1 = swr.fetch('race', () => { forceRunCount += 1; return dNew.promise; }, { force: true });
  const pF2 = swr.fetch('race', async () => { forceRunCount += 1; return 'dup'; }, { force: true });
  const pCold = swr.fetch('race', async () => 'should-reuse-force');
  assert.equal(forceRunCount, 1);
  dNew.resolve('new-force-val');
  assert.equal(await pF1, 'new-force-val');
  assert.equal(await pF2, 'new-force-val');
  assert.equal(await pCold, 'new-force-val');
  dOld.resolve('old-normal-val');
  await pOld;
  assert.equal(swr.peek('race')?.data, 'new-force-val', '旧普通响应绝不得覆写强刷结果');
});

await test('6.3 swrCache: useStore.subscribe 按全量 remoteAuth 派生存域（pending -> local -> tunnel:restricted）隔离并中止旧域在途', async () => {
  assert.equal(deriveScopeFromState({ remoteAuth: { resolved: false, isLocal: false, viaTunnel: false, accessProfile: null } }), 'pending');
  assert.equal(deriveScopeFromState({ remoteAuth: { resolved: true, isLocal: true, viaTunnel: false, accessProfile: null } }), 'local');
  assert.equal(deriveScopeFromState({ remoteAuth: { resolved: true, isLocal: false, viaTunnel: true, accessProfile: null } }), 'tunnel:restricted');
  assert.equal(deriveScopeFromState({ remoteAuth: { resolved: true, isLocal: false, viaTunnel: true, accessProfile: 'standard' } }), 'tunnel:standard');
  assert.equal(deriveScopeFromState({ remoteAuth: { resolved: true, isLocal: false, viaTunnel: false, accessProfile: 'lan-parity' } }), 'remote:lan-parity');

  clearSwrCache();
  // 1) 未解析态 pending -> 本机 local：首帧落定立即清域并中止 pending 在途
  useStore.setState({ remoteAuth: { resolved: false, isLocal: false, viaTunnel: false, accessProfile: null } });
  assert.equal(getSwrScope(), 'pending');
  setSwrValue('pending-key', { p: 1 });
  const dPending = deferred();
  let pendingAborted = false;
  const reqPending = fetchSwr('pending-inflight', ({ signal }) => {
    signal.addEventListener('abort', () => { pendingAborted = true; });
    return dPending.promise;
  });

  useStore.setState({ remoteAuth: { resolved: true, isLocal: true, viaTunnel: false, accessProfile: null } });
  assert.equal(getSwrScope(), 'local');
  assert.equal(pendingAborted, true, 'pending -> local 须中止旧域在途');
  assert.equal(peekSwr('pending-key'), null, 'pending -> local 须清空旧域缓存');
  dPending.resolve('late-pending');
  await reqPending;
  assert.equal(peekSwr('pending-inflight'), null, 'pending 晚到响应绝不得写入 local 域');

  // 2) 无关 store 字段更新不得清空缓存
  setSwrValue('scope-key', { v: 1 });
  useStore.setState({ providerRows: [] });
  assert.deepEqual(peekSwr('scope-key')?.data, { v: 1 }, '无关 store 更新不得清空 SWR 缓存');

  // 3) local -> tunnel:restricted：发起在途请求后切隧道受限态，立即 abort 并清空
  const d = deferred();
  let abortedOnScope = false;
  const pending = fetchSwr('in-flight-scope', ({ signal }) => {
    signal.addEventListener('abort', () => { abortedOnScope = true; });
    return d.promise;
  });
  useStore.setState({ remoteAuth: { resolved: true, isLocal: false, viaTunnel: true, accessProfile: null } });
  assert.equal(getSwrScope(), 'tunnel:restricted');
  assert.equal(abortedOnScope, true, 'local -> tunnel:restricted 须立即中止旧域在途请求');
  assert.equal(peekSwr('scope-key'), null, 'local -> tunnel:restricted 须清空旧域缓存');

  d.resolve('late-from-old-scope');
  await pending;
  assert.equal(peekSwr('in-flight-scope'), null, '旧域晚到响应绝不得写入新域缓存');

  // 还原 store
  useStore.setState({ remoteAuth: { resolved: false, isLocal: false, viaTunnel: false, accessProfile: null }, remoteAccessProfile: null });
  clearSwrCache();
});

console.log(`\ncheck-r353-swr-cache-and-gate: ${passed} passed, 0 failed`);
