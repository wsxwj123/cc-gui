#!/usr/bin/env node
// r362 白盒单元测试：
// 1. browser-prefs.js 全向量 URL/IP/端口/BiDi/元数据域名校验、未知字段拒收与快捷端口去重；
// 2. browser-prefs.json BOM 读取、符号链接拒写、不可读保护、超 64 KiB 损坏备份与按数值降序 3 份剪枝、并发写与锁外钩子不死锁；
// 3. managed-browser-guard.js 三端同构元数据域名（含尾随点）与 BiDi/控制符拦截；
// 4. browserUrlRouter.js Omnibox 9 级优先级矩阵与 window.location.port 动态端口拦截；
// 5. dev-servers 候选裁剪与真实 IPv4 / 仅 IPv6 双栈探活；
// 6. clearProfileDataOnDisk 两阶段软链预扫描防半清理态、ENOENT 幂等与完整 WAL 白名单；
// 7. 公网 LOCAL_ONLY 门禁、index.js 跳过 25 MiB parser 与设置中心精确 6 组 18 项不变量。
// Run: node tests/unit/check-r362-browser-ux-redesign.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

import {
  BROWSER_PREFS_MAX_BYTES,
  BUILTIN_DEV_PORT_CATALOG,
  BrowserPrefsError,
  browserPrefsFilePath,
  pruneCorruptBackups,
  readBrowserPrefs,
  registerBrowserPrefsChangedHook,
  updateBrowserPrefs,
  validateCustomHomepageUrl,
  validateQuickPorts,
} from '../../server/utils/browser-prefs.js';
import { withSettingsWriteLock } from '../../server/utils/settings-lock.js';
import {
  checkTargetUrl,
  isMetadataReservedDomain,
  validateUrlSyntax,
} from '../../server/utils/managed-browser-guard.js';
import { isAbsoluteLocalOnlyEndpoint, pathNormalizationMiddleware } from '../../server/services/local-only-gate.js';
import { isDirectLocalReq } from '../../server/services/auth.js';
import prefsRoutes from '../../server/routes/prefs.js';
import webPreviewRoutes, {
  buildDevServerCandidates,
  probeLoopbackDevServerPort,
} from '../../server/routes/web-preview.js';
import managedBrowserRoutes, { managedBrowserPreGate } from '../../server/routes/managed-browser.js';
import {
  BROWSER_DATA_CLEAR_WHITELIST,
  clearManagedBrowserData,
  clearProfileDataOnDisk,
} from '../../server/services/managed-browser-controller.js';
import { assertSafeProfileDirectory } from '../../server/services/managed-browser-lock.js';
import {
  buildSearchUrl,
  classifyBrowserUrl,
  normalizeUnifiedBrowserInput,
  resolveOmniboxInput,
} from '../../client/src/utils/browserUrlRouter.js';
import { BUILTIN_BROWSER_UI_ENABLED } from '../../client/src/utils/layoutBudget.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
let passed = 0;
let failed = 0;

async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  ✗ ${name}\n      ${err?.stack || err?.message || err}`);
  }
}

async function withTempDir(prefix, fn) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

console.log('r362-browser-ux-redesign 白盒单元测试');

// ── 1. browser-prefs.js 全向量校验 ──────────────────────────────────────────
await check('1. validateCustomHomepageUrl 拦截全部非法/SSRF/BiDi/元数据域名向量并放行合法路径 @ 与高位回环', () => {
  const badUrls = [
    'JaVaScRiPt:alert(1)',
    'java\tscript:alert(1)',
    '\thttps://example.com/',
    'https://example.com/\n',
    '\uFEFFhttps://example.com/',
    'https://example.com/\u202eabc',
    'file:///etc/passwd',
    'chrome://settings',
    'about:blank',
    'blob:https://example.com/1',
    'https://example.com\\evil',
    'https://u:p@example.com/',
    'http://127.0.0.1:0/',
    'http://127.0.0.1:99999/',
    'http://127.0.0.1:22/',
    'http://127.0.0.1:6677/',
    'http://127.0.0.1:6955/',
    'http://localhost:8788/',
    'http://0.0.0.0:8080/',
    'http://0.5/',
    'http://169.254.169.254/latest/meta-data/',
    'http://100.100.100.200/',
    'http://[::ffff:a9fe:a9fe]/',
    'http://[fe80::1]/',
    'http://[fd00:ec2::254]/',
    'http://metadata.google.internal/',
    'http://metadata.google.internal./',
    'http://sub.metadata.google.internal/computeMetadata/v1/',
    'http://metadata.goog./',
    'http://instance-data/',
    `https://example.com/${'a'.repeat(2100)}`,
  ];
  for (const u of badUrls) {
    const res = validateCustomHomepageUrl(u, { appPort: 6955 });
    assert.equal(res.ok, false, `应拦截非法自定义主页: ${JSON.stringify(u)}`);
    assert.equal(res.code, 'INVALID_INPUT');
  }

  // 合法向量：路径 @、高位回环、IPv6 回环、首尾普通空格 0x20
  const ok1 = validateCustomHomepageUrl('  https://youtube.com/@channel  ', { appPort: 6955 });
  assert.equal(ok1.ok, true);
  assert.equal(ok1.normalized, 'https://youtube.com/@channel');

  const ok2 = validateCustomHomepageUrl('http://127.0.0.1:5173/home', { appPort: 6955 });
  assert.equal(ok2.ok, true);
  assert.equal(ok2.normalized, 'http://127.0.0.1:5173/home');

  const ok3 = validateCustomHomepageUrl('http://[::1]:3000/', { appPort: 6955 });
  assert.equal(ok3.ok, true);
});

await check('2. validateQuickPorts 校验端口边界/未知键/受保护端口与重复端口保序去重', () => {
  const dedup = validateQuickPorts([
    { label: 'App A', port: 5173 },
    { label: 'App B', port: 6006 },
    { label: 'Dup A', port: 5173 },
  ], { appPort: 6955 });
  assert.equal(dedup.ok, true);
  assert.deepEqual(dedup.quickPorts, [
    { label: 'App A', port: 5173 },
    { label: 'App B', port: 6006 },
  ]);

  assert.equal(validateQuickPorts([{ label: 'Bad', port: 80 }]).ok, false);
  assert.equal(validateQuickPorts([{ label: 'Bad', port: 6677 }]).ok, false);
  assert.equal(validateQuickPorts([{ label: 'Bad', port: 6955 }], { appPort: 6955 }).ok, false);
  assert.equal(validateQuickPorts([{ label: 'Bad', port: 70000 }]).ok, false);
  assert.equal(validateQuickPorts([{ label: 'Extra', port: 5173, hack: 1 }]).ok, false);
  assert.equal(validateQuickPorts(Array.from({ length: 13 }, (_, i) => ({ label: `P${i}`, port: 5000 + i }))).ok, false);
});

// ── 2. 磁盘持久化、BOM、软链、不可读、超大损坏备份与 3 份数值剪枝、锁释放顺序 ──
await check('3. browser-prefs.json BOM 读取、未知字段拒收、软链保护、超 64 KiB 损坏备份与 3 份数值剪枝', async () => {
  await withTempDir('r362-prefs-', async (tmpHome) => {
    const filePath = browserPrefsFilePath(tmpHome);
    const dir = path.dirname(filePath);

    // ENOENT 返回默认 5 端口 + Builtin 9 项目录
    const def = await readBrowserPrefs({ homeOverride: tmpHome });
    assert.equal(def.homepageMode, 'start-page');
    assert.equal(def.searchEngine, 'bing');
    assert.equal(def.quickPorts.length, 5);
    assert.equal(BUILTIN_DEV_PORT_CATALOG.length, 9);

    // 带前导 UTF-8 BOM 的合法文件正常读取
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(
      filePath,
      `\uFEFF${JSON.stringify({ homepageMode: 'start-page', customHomepageUrl: '', searchEngine: 'google', quickPorts: [{ label: 'Demo', port: 5173 }] })}`,
      'utf8',
    );
    const bomRead = await readBrowserPrefs({ homeOverride: tmpHome });
    assert.equal(bomRead.searchEngine, 'google');
    assert.deepEqual(bomRead.quickPorts, [{ label: 'Demo', port: 5173 }]);

    // 未知字段与空 customHomepageUrl 均返 400 INVALID_INPUT
    await assert.rejects(
      () => updateBrowserPrefs({ searchEngine: 'baidu', extraHack: 1 }, { homeOverride: tmpHome }),
      (e) => e instanceof BrowserPrefsError && e.status === 400 && e.code === 'INVALID_INPUT',
    );
    await assert.rejects(
      () => updateBrowserPrefs({ homepageMode: 'custom-url', customHomepageUrl: '' }, { homeOverride: tmpHome }),
      (e) => e instanceof BrowserPrefsError && e.status === 400 && e.code === 'INVALID_INPUT',
    );

    // 超 64 KiB（128 KiB）损坏文件 + 连续 5 次损坏写入 → 均备份且剪枝仅留最新 3 份
    for (let i = 0; i < 5; i += 1) {
      const corruptPayload = i === 0 ? Buffer.alloc(BROWSER_PREFS_MAX_BYTES + 64 * 1024, 0x78) : Buffer.from(`{broken-${i}`);
      await fsp.writeFile(filePath, corruptPayload);
      const updated = await updateBrowserPrefs({ searchEngine: i % 2 === 0 ? 'duckduckgo' : 'bing' }, { homeOverride: tmpHome });
      assert.equal(updated.searchEngine, i % 2 === 0 ? 'duckduckgo' : 'bing');
    }
    const backups = (await fsp.readdir(dir)).filter((n) => n.startsWith('browser-prefs.json.corrupt-'));
    assert.equal(backups.length, 3, `应剪枝保留最新 3 份损坏备份，实际 ${backups.length}: ${backups.join(', ')}`);
    if (process.platform !== 'win32') {
      for (const b of backups) {
        const st = await fsp.lstat(path.join(dir, b));
        assert.equal(st.mode & 0o777, 0o600, `损坏备份 ${b} 权限须为 0600`);
      }
    }

    // 数值降序剪枝校验（10 > 9，字典序会误把 "9" 排在 "10" 前）
    await fsp.writeFile(path.join(dir, 'browser-prefs.json.corrupt-1000-9-aaaa'), 'old9');
    await fsp.writeFile(path.join(dir, 'browser-prefs.json.corrupt-1000-10-bbbb'), 'new10');
    await fsp.writeFile(path.join(dir, 'browser-prefs.json.corrupt-1000-2-cccc'), 'old2');
    await fsp.writeFile(path.join(dir, 'browser-prefs.json.corrupt-1000-11-dddd'), 'new11');
    await pruneCorruptBackups(filePath, 3);
    const afterPrune = (await fsp.readdir(dir)).filter((n) => n.startsWith('browser-prefs.json.corrupt-'));
    assert.equal(afterPrune.length, 3);
    assert.equal(afterPrune.some((n) => n.includes('-2-cccc')), false, '最旧 seq=2 应被剪枝');

    // 并发 5 路写 + 锁释放后变更钩子内重入 withSettingsWriteLock 绝不死锁
    let hookReentered = false;
    const unreg = registerBrowserPrefsChangedHook(() => {
      void withSettingsWriteLock(async () => {
        hookReentered = true;
      });
    });
    try {
      await Promise.all([
        updateBrowserPrefs({ searchEngine: 'bing' }, { homeOverride: tmpHome }),
        updateBrowserPrefs({ searchEngine: 'google' }, { homeOverride: tmpHome }),
        updateBrowserPrefs({ searchEngine: 'duckduckgo' }, { homeOverride: tmpHome }),
        updateBrowserPrefs({ searchEngine: 'baidu' }, { homeOverride: tmpHome }),
        updateBrowserPrefs({ searchEngine: 'bing' }, { homeOverride: tmpHome }),
      ]);
      // 等待微任务刷新验证锁内钩子未卡死
      await withSettingsWriteLock(async () => {});
      assert.equal(hookReentered, true, '变更钩子应在锁释放后执行且可安全排队');
      const finalParsed = JSON.parse(await fsp.readFile(filePath, 'utf8'));
      assert.equal(finalParsed.searchEngine, 'bing');
    } finally {
      unreg();
    }

    // 符号链接目标拒绝覆盖写（500 STORAGE_WRITE_FAILED 且不修改链接指向文件）
    const outsideTarget = path.join(tmpHome, 'outside-secret.txt');
    await fsp.writeFile(outsideTarget, 'UNTOUCHED', 'utf8');
    await fsp.unlink(filePath);
    await fsp.symlink(outsideTarget, filePath);
    await assert.rejects(
      () => updateBrowserPrefs({ searchEngine: 'google' }, { homeOverride: tmpHome }),
      (e) => e instanceof BrowserPrefsError && e.status === 500 && e.code === 'STORAGE_WRITE_FAILED',
    );
    assert.equal(await fsp.readFile(outsideTarget, 'utf8'), 'UNTOUCHED');
    await fsp.unlink(filePath);

    // POSIX chmod 000 不可读保护：GET 保守返回，PUT 返 500 且原盘不变
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      await fsp.writeFile(filePath, JSON.stringify({ searchEngine: 'baidu' }), 'utf8');
      await fsp.chmod(filePath, 0o000);
      try {
        const gRes = await readBrowserPrefs({ homeOverride: tmpHome });
        assert.equal(typeof gRes.searchEngine, 'string');
        await assert.rejects(
          () => updateBrowserPrefs({ searchEngine: 'google' }, { homeOverride: tmpHome }),
          (e) => e instanceof BrowserPrefsError && e.status === 500 && e.code === 'STORAGE_WRITE_FAILED',
        );
      } finally {
        await fsp.chmod(filePath, 0o600);
      }
      assert.equal(JSON.parse(await fsp.readFile(filePath, 'utf8')).searchEngine, 'baidu');
    }
  });
});

// ── 3. managed-browser-guard.js 三端同构校验 ───────────────────────────────
await check('4. managed-browser-guard.js 同步拦截元数据保留域名（含尾随点）及 BiDi/前导制表符', async () => {
  assert.equal(isMetadataReservedDomain('metadata.google.internal'), true);
  assert.equal(isMetadataReservedDomain('metadata.google.internal.'), true);
  assert.equal(isMetadataReservedDomain('sub.metadata.google.internal..'), true);
  assert.equal(isMetadataReservedDomain('metadata.goog'), true);
  assert.equal(isMetadataReservedDomain('instance-data.'), true);
  assert.equal(isMetadataReservedDomain('example.com'), false);

  assert.equal(validateUrlSyntax('\thttps://example.com/').ok, false);
  assert.equal(validateUrlSyntax('\uFEFFhttps://example.com/').ok, false);
  assert.equal(validateUrlSyntax('https://example.com/\u202etest').ok, false);

  for (const url of [
    'http://metadata.google.internal/',
    'http://metadata.google.internal./',
    'http://sub.metadata.google.internal/',
    'http://metadata.goog/',
    'http://instance-data/',
  ]) {
    const verdict = await checkTargetUrl(url, { allowAboutBlank: false });
    assert.equal(verdict.ok, false, `checkTargetUrl 应拦截 ${url}`);
    assert.equal(verdict.status, 403);
    assert.equal(verdict.code, 'MB_TARGET_FORBIDDEN');
  }
});

// ── 4. Omnibox 9 级优先级矩阵与同构安全收口 ───────────────────────────────
await check('5. resolveOmniboxInput 9 级优先级矩阵（含纯小数/版本号/静态文件/新 TLD/全安全向量/window.location.port）', () => {
  // 空输入
  assert.equal(resolveOmniboxInput('   ').kind, 'empty');

  // 应走搜索引擎（绝不误判为 IP 或非法 URL）
  for (const q of ['react: hooks', '0.5', '0.2.511', '1.5', '3.14.15', '2026', 'README.md', 'package.json', 'site:github.com', '中文 检索']) {
    const r = resolveOmniboxInput(q, { searchEngine: 'google' });
    assert.equal(r.kind, 'search', `应走搜索: ${q}，实得 ${JSON.stringify(r)}`);
    assert.equal(r.url, buildSearchUrl(q, 'google'));
  }

  // 合法新 TLD（不被静态后缀排除表误杀）与路径 @
  for (const domain of ['claude.ai', 'socket.io', 'vite.dev', 'https://youtube.com/@channel']) {
    const r = resolveOmniboxInput(domain);
    assert.equal(r.kind, 'url', `应识别为合法网址: ${domain}，实得 ${JSON.stringify(r)}`);
    assert.ok(r.url.startsWith('https://'));
  }

  // 端口短写、双栈回环与内网带端口
  const p5173 = resolveOmniboxInput(':5173');
  assert.equal(p5173.kind, 'url');
  assert.equal(p5173.engine, 'local-direct');
  assert.equal(p5173.url, 'http://localhost:5173/');

  const loc = resolveOmniboxInput('localhost:5173/a');
  assert.equal(loc.kind, 'url');
  assert.equal(loc.engine, 'local-direct');

  const v6 = resolveOmniboxInput('[::1]:5173/a');
  assert.equal(v6.kind, 'url');
  assert.equal(v6.engine, 'local-direct');

  const intranet = resolveOmniboxInput('dev-box:8080');
  assert.equal(intranet.kind, 'url');
  assert.equal(intranet.engine, 'managed-canvas');
  assert.equal(intranet.url, 'http://dev-box:8080/');

  // 全部恶意/非法向量必须 blocked（绝不送搜索引擎）
  const blockedInputs = [
    'JaVaScRiPt:alert(1)',
    'java\tscript:alert(1)',
    'file:///etc/passwd',
    'chrome://settings',
    'blob:https://a/1',
    'C:\\Users\\demo',
    'C:/Users/demo',
    '\\\\server\\share',
    '169.254.169.254',
    '169.254.169.254?a=1',
    '0.0.0.0:8080',
    '0.0',
    '0.5:8080',
    'http://0.5/',
    '127.1:22',
    'http://[::ffff:a9fe:a9fe]/',
    'http://metadata.google.internal/',
    'http://metadata.google.internal./',
    'http://sub.metadata.google.internal/',
    'metadata.google.internal.',
    'http://127.0.0.1:6677/',
    ':0',
    ':99999',
    ':6677',
    'https://u:p@example.com/',
    'https://example.com/\u202e',
    '\thttps://example.com/',
    '\uFEFFhttps://example.com/',
  ];
  for (const inp of blockedInputs) {
    const r = resolveOmniboxInput(inp);
    assert.equal(r.kind, 'blocked', `应拦截向量 ${JSON.stringify(inp)}，实得 ${JSON.stringify(r)}`);
  }

  // window.location.port 自动并入前端动态受保护端口集
  const prevWin = globalThis.window;
  try {
    globalThis.window = { location: { protocol: 'http:', hostname: '127.0.0.1', port: '6961' } };
    const selfPort = resolveOmniboxInput('http://127.0.0.1:6961/');
    assert.equal(selfPort.kind, 'blocked');
    assert.equal(selfPort.code, 'MB_TARGET_FORBIDDEN');
    const c2 = classifyBrowserUrl('http://localhost:6961/');
    assert.equal(c2.ok, false);
    assert.equal(c2.code, 'MB_TARGET_FORBIDDEN');
  } finally {
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
  }
});

// ── 5. dev-servers 候选裁剪与双栈探活 ───────────────────────────────────────
await check('6. dev-servers 候选裁剪上限 16 + 双栈探活（仅 IPv4 返 localhost、仅 IPv6 返 [::1]）', async () => {
  const userPorts = Array.from({ length: 12 }, (_, i) => ({ label: `U${i}`, port: 6100 + i }));
  const candidates = buildDevServerCandidates(userPorts, new Set([6100, 6677, 5173]));
  assert.equal(candidates.length, 16);
  assert.equal(candidates.some((c) => c.port === 6100 || c.port === 6677 || c.port === 5173), false);
  assert.equal(candidates[0].port, 6101);

  const srv4 = net.createServer();
  await new Promise((r) => srv4.listen(0, '127.0.0.1', r));
  const port4 = srv4.address().port;
  try {
    const hit4 = await probeLoopbackDevServerPort(port4, 'V4App', 300);
    assert.ok(hit4 && hit4.alive === true);
    assert.equal(hit4.url, `http://localhost:${port4}`);
  } finally {
    await new Promise((r) => srv4.close(r));
  }

  // 测试仅 IPv6 ::1 监听（若当前宿主支持 ::1）
  let srv6 = null;
  try {
    srv6 = net.createServer();
    await new Promise((resolve, reject) => {
      srv6.once('error', reject);
      srv6.listen({ port: 0, host: '::1', ipv6Only: true }, resolve);
    });
    const port6 = srv6.address().port;
    const hit6 = await probeLoopbackDevServerPort(port6, 'V6OnlyApp', 300);
    assert.ok(hit6 && hit6.alive === true);
    assert.equal(hit6.url, `http://[::1]:${port6}`);
  } catch (err) {
    if (err?.code !== 'EADDRNOTAVAIL' && err?.code !== 'EAFNOSUPPORT') throw err;
  } finally {
    if (srv6) await new Promise((r) => srv6.close(() => r()));
  }
});

// ── 6. clearProfileDataOnDisk 两阶段软链预扫描防半清理态与 ENOENT 幂等 ────────
await check('7. clearProfileDataOnDisk：ENOENT 幂等、遇软链零半清理态中止、完整 WAL 清理且保留 Preferences/Bookmarks', async () => {
  await withTempDir('r362-clear-', async (tmpHome) => {
    const profileDir = path.join(tmpHome, '.claude-gui', 'browser-profiles', 'default');

    // ① 不存在目录幂等成功
    await clearProfileDataOnDisk(profileDir, ['cookies', 'cache', 'history'], { homeOverride: tmpHome });

    // ② 构造完整白名单 + WAL + 非白名单文件 + 外部软链诱饵
    const defDir = path.join(profileDir, 'Default');
    const netDir = path.join(defDir, 'Network');
    const cacheDir = path.join(defDir, 'Cache');
    const outsideDir = path.join(tmpHome, 'outside-do-not-delete');
    await fsp.mkdir(netDir, { recursive: true });
    await fsp.mkdir(cacheDir, { recursive: true });
    await fsp.mkdir(outsideDir, { recursive: true });

    await fsp.writeFile(path.join(outsideDir, 'precious.txt'), 'KEEP_OUTSIDE');
    await fsp.writeFile(path.join(defDir, 'Preferences'), '{"ok":true}');
    await fsp.writeFile(path.join(defDir, 'Bookmarks'), '{"roots":{}}');
    await fsp.writeFile(path.join(defDir, 'Cookies'), 'c1');
    await fsp.writeFile(path.join(defDir, 'Cookies-wal'), 'cw1');
    await fsp.writeFile(path.join(netDir, 'Cookies'), 'nc1');
    await fsp.writeFile(path.join(netDir, 'Cookies-shm'), 'ns1');
    await fsp.writeFile(path.join(defDir, 'History'), 'h1');
    await fsp.writeFile(path.join(defDir, 'History-wal'), 'hw1');
    await fsp.writeFile(path.join(defDir, 'Top Sites-wal'), 'tw1');
    await fsp.writeFile(path.join(cacheDir, 'f1.bin'), 'cache-bytes');
    await fsp.symlink(outsideDir, path.join(cacheDir, 'evil-link'));

    // ③ 带软链清理 cookies + cache：阶段 1 预扫描必须整体中止，连先序 Default/Cookies 都不得提前删（零半清理态）
    await assert.rejects(
      () => clearProfileDataOnDisk(profileDir, ['cookies', 'cache'], { homeOverride: tmpHome }),
      (e) => e?.status === 409 && e?.code === 'MB_PROFILE_LOCK_CONFLICT',
    );
    assert.equal(await fsp.readFile(path.join(outsideDir, 'precious.txt'), 'utf8'), 'KEEP_OUTSIDE');
    assert.equal(await fsp.readFile(path.join(defDir, 'Cookies'), 'utf8'), 'c1', '先序 Cookies 不得在软链中止前被删（防半清理态）');
    assert.equal(await fsp.readFile(path.join(netDir, 'Cookies'), 'utf8'), 'nc1');

    // ④ 移除软链后清理全部 3 scope：白名单与 WAL 全删，Preferences 与 Bookmarks 完好
    await fsp.unlink(path.join(cacheDir, 'evil-link'));
    await clearProfileDataOnDisk(profileDir, ['cookies', 'cache', 'history'], { homeOverride: tmpHome });
    assert.equal(fs.existsSync(path.join(defDir, 'Cookies')), false);
    assert.equal(fs.existsSync(path.join(defDir, 'Cookies-wal')), false);
    assert.equal(fs.existsSync(path.join(netDir, 'Cookies')), false);
    assert.equal(fs.existsSync(path.join(netDir, 'Cookies-shm')), false);
    assert.equal(fs.existsSync(path.join(defDir, 'History')), false);
    assert.equal(fs.existsSync(path.join(defDir, 'History-wal')), false);
    assert.equal(fs.existsSync(path.join(defDir, 'Top Sites-wal')), false);
    assert.equal(fs.existsSync(cacheDir), false);
    assert.equal(await fsp.readFile(path.join(defDir, 'Preferences'), 'utf8'), '{"ok":true}');
    assert.equal(await fsp.readFile(path.join(defDir, 'Bookmarks'), 'utf8'), '{"roots":{}}');
    assert.equal(BROWSER_DATA_CLEAR_WHITELIST.cookies.includes('Default/Network/Cookies-wal'), true);
    assert.equal(BROWSER_DATA_CLEAR_WHITELIST.history.includes('Default/Top Sites-shm'), true);
  });
});

// ── 7. 公网门禁与设置中心 6 组（17/18 项按开关门控）静态不变量 ──────────────────────────────
await check('8. 公网 LOCAL_ONLY 门禁、index.js 跳过 25 MiB 解析器与设置中心 6 组（按开关 17/18 项）不变量', () => {
  assert.equal(isAbsoluteLocalOnlyEndpoint('GET', '/api/prefs/browser'), true);
  assert.equal(isAbsoluteLocalOnlyEndpoint('PUT', '/api/prefs/browser'), true);

  const indexSrc = fs.readFileSync(path.join(ROOT, 'server/index.js'), 'utf8');
  assert.ok(indexSrc.includes("matchesApiPrefix(req, '/api/prefs/browser')"), 'server/index.js 须跳过 /api/prefs/browser 的全局 25 MiB 解析器');

  const settingsSrc = fs.readFileSync(path.join(ROOT, 'client/src/components/SettingsPanel.jsx'), 'utf8');
  const groupsMatch = settingsSrc.match(/export const SETTINGS_GROUPS = Object\.freeze\(\[([\s\S]*?)\]\);/);
  assert.ok(groupsMatch, '未找到 SETTINGS_GROUPS 定义');
  const groupIds = [...groupsMatch[1].matchAll(/^\s*id:\s*'([^']+)'/gm)].map((m) => m[1]);
  const allDeclaredItemIds = [...groupsMatch[1].matchAll(/\{\s*id:\s*'([^']+)',\s*label:[^}\n]+icon:/g)].map((m) => m[1]);
  const activeItemIds = BUILTIN_BROWSER_UI_ENABLED
    ? allDeclaredItemIds
    : allDeclaredItemIds.filter((id) => id !== 'browser');
  assert.equal(groupIds.length, 6, `应精确为 6 组，实得 ${groupIds.length}`);
  assert.equal(allDeclaredItemIds.length, 18, `源码声明应保留完整 18 项以便一键恢复，实得 ${allDeclaredItemIds.length}`);
  assert.equal(activeItemIds.length, BUILTIN_BROWSER_UI_ENABLED ? 18 : 17, `当前开关下激活项应为 ${BUILTIN_BROWSER_UI_ENABLED ? 18 : 17} 项`);
  assert.ok(groupsMatch[1].includes('BUILTIN_BROWSER_UI_ENABLED'), 'SETTINGS_GROUPS 须按 BUILTIN_BROWSER_UI_ENABLED 门控 browser 项');
  const extIdx = allDeclaredItemIds.indexOf('extensions');
  const browserIdx = allDeclaredItemIds.indexOf('browser');
  const compIdx = allDeclaredItemIds.indexOf('computer');
  assert.ok(extIdx >= 0 && browserIdx === extIdx + 1 && compIdx === browserIdx + 1, 'browser 须位于 extensions 与 computer 之间');

  // 新建组件零原生 select 元素、含 rAF 合批 RO 与两段式 remoteAuth
  const tabSrc = fs.readFileSync(path.join(ROOT, 'client/src/components/BrowserSettingsTab.jsx'), 'utf8');
  const tabCodeOnly = tabSrc.replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.equal(/<select\b/.test(tabCodeOnly), false, 'BrowserSettingsTab 禁止使用原生 select 元素');
  assert.ok(tabSrc.includes('useStore((s) => s.remoteAuth)'), 'BrowserSettingsTab 须响应式订阅 store.remoteAuth');

  const toolbarSrc = fs.readFileSync(path.join(ROOT, 'client/src/components/BrowserToolbar.jsx'), 'utf8');
  assert.ok(toolbarSrc.includes('requestAnimationFrame') && toolbarSrc.includes('cancelAnimationFrame'), 'BrowserToolbar 须将 RO 回调合批进单帧 rAF');

  const panelSrc = fs.readFileSync(path.join(ROOT, 'client/src/components/WorkBrowserPanel.jsx'), 'utf8');
  assert.ok(panelSrc.includes('useStore((s) => s.remoteAuth)'), 'WorkBrowserPanel 须响应式订阅 store.remoteAuth');
  assert.equal(panelSrc.includes('智能双引擎浏览器'), false, 'WorkBrowserPanel 不得残留旧科普卡文案');
  assert.equal(panelSrc.includes('启动内嵌画布'), false, 'WorkBrowserPanel 不得残留手动「启动内嵌画布」按钮');
});

// ── 8. R1 审计回归：反代转发头全量 403、空体 415/编码/非法 UTF-8、本地文件预览源封禁 ──
function rawHttpRequest(port, { method = 'GET', reqPath = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== null && body !== undefined) req.write(body);
    req.end();
  });
}

await check('9. 反代转发头（x-forwarded-host / x-forwarded-proto / true-client-ip）全量 403 与 POST data/clear 严格解析（空体 415/压缩 415/非法 UTF-8 400）', async () => {
  const app = express();
  app.use(pathNormalizationMiddleware);
  app.use(managedBrowserPreGate);
  app.use('/api', prefsRoutes);
  app.use('/api', webPreviewRoutes);
  app.use('/api', managedBrowserRoutes);

  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    // 1) isDirectLocalReq 与三组端点均拒绝 x-forwarded-host / x-forwarded-proto / true-client-ip
    const proxyHeaders = [
      { 'x-forwarded-host': 'evil.example.com' },
      { 'x-forwarded-proto': 'https' },
      { 'true-client-ip': '203.0.113.9' },
    ];
    for (const hdr of proxyHeaders) {
      const fakeReq = { socket: { remoteAddress: '127.0.0.1' }, headers: { host: `127.0.0.1:${port}`, ...hdr } };
      assert.equal(isDirectLocalReq(fakeReq), false, `isDirectLocalReq 须拦截 ${Object.keys(hdr)[0]}`);

      const rPrefs = await rawHttpRequest(port, { method: 'GET', reqPath: '/api/prefs/browser', headers: hdr });
      assert.equal(rPrefs.status, 403, `/api/prefs/browser 须拦截 ${Object.keys(hdr)[0]}`);
      assert.equal(rPrefs.json?.code, 'LOCAL_ONLY');

      const rDev = await rawHttpRequest(port, { method: 'GET', reqPath: '/api/web-preview/dev-servers', headers: hdr });
      assert.equal(rDev.status, 403, `/api/web-preview/dev-servers 须拦截 ${Object.keys(hdr)[0]}`);
      assert.equal(rDev.json?.code, 'PREVIEW_LOCAL_ONLY');

      const rMb = await rawHttpRequest(port, { method: 'GET', reqPath: '/api/managed-browser/status', headers: hdr });
      assert.equal(rMb.status, 403, `/api/managed-browser/status 须拦截 ${Object.keys(hdr)[0]}`);
      assert.equal(rMb.json?.code, 'MB_LOCAL_ONLY');
    }

    // 2) POST /api/managed-browser/data/clear 空体无 Content-Type -> 415 + Connection: close
    const rEmptyNoCt = await rawHttpRequest(port, {
      method: 'POST',
      reqPath: '/api/managed-browser/data/clear',
      headers: { 'Content-Length': '0' },
    });
    assert.equal(rEmptyNoCt.status, 415);
    assert.equal(rEmptyNoCt.json?.code, 'MB_UNSUPPORTED_MEDIA_TYPE');
    assert.equal(String(rEmptyNoCt.headers.connection || '').toLowerCase(), 'close');

    // 3) POST /api/managed-browser/data/clear 非 identity Content-Encoding -> 415 + Connection: close
    const rGzip = await rawHttpRequest(port, {
      method: 'POST',
      reqPath: '/api/managed-browser/data/clear',
      headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
      body: Buffer.from('{}'),
    });
    assert.equal(rGzip.status, 415);
    assert.equal(rGzip.json?.code, 'MB_UNSUPPORTED_MEDIA_TYPE');
    assert.equal(String(rGzip.headers.connection || '').toLowerCase(), 'close');

    // 4) POST /api/managed-browser/data/clear 非法 UTF-8 字节 -> 400 MB_INVALID_INPUT
    const rBadUtf8 = await rawHttpRequest(port, {
      method: 'POST',
      reqPath: '/api/managed-browser/data/clear',
      headers: { 'Content-Type': 'application/json' },
      body: Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x7d]),
    });
    assert.equal(rBadUtf8.status, 400);
    assert.equal(rBadUtf8.json?.code, 'MB_INVALID_INPUT');

    // 5) 双层本地文件预览隔离源拦截源码断言
    const indexSrc = fs.readFileSync(path.join(ROOT, 'server/index.js'), 'utf8');
    const mbRouteSrc = fs.readFileSync(path.join(ROOT, 'server/routes/managed-browser.js'), 'utf8');
    const prefsRouteSrc = fs.readFileSync(path.join(ROOT, 'server/routes/prefs.js'), 'utf8');
    assert.ok(indexSrc.includes('isActiveLocalFilePreviewOrigin(origin)'), 'server/index.js 须拦截本地文件预览隔离源');
    assert.ok(mbRouteSrc.includes('isActiveLocalFilePreviewOrigin(req.headers.origin)'), 'managed-browser.js 须拦截本地文件预览隔离源');
    assert.equal(prefsRouteSrc.includes('req.readableEnded'), false, 'prefs.js 不得残留面向单元测试的 req.readableEnded 分支');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

// ── 9. R1 审计回归：clearing 过渡态并发 409、Windows ENOTEMPTY 与父目录 ~/.claude-gui 软链检查 ──
await check('10. clearing 过渡态并发 409、Windows ENOTEMPTY 退避集合与父目录 ~/.claude-gui 软链拦截', async () => {
  await withTempDir('r362-clearing-race-', async (tmpHome) => {
    const profileDir = path.join(tmpHome, '.claude-gui', 'browser-profiles', 'default');
    const defDir = path.join(profileDir, 'Default');
    await fsp.mkdir(defDir, { recursive: true });
    await fsp.writeFile(path.join(defDir, 'Cookies'), 'cookie-data');
    await fsp.writeFile(path.join(defDir, 'History'), 'history-data');

    // 同一 tick 并发触发两次 clearManagedBrowserData：前者同步抢占 clearing，后者必须精确抛 409 MB_PROFILE_LOCK_CONFLICT
    const p1 = clearManagedBrowserData({ profileId: 'default', scopes: ['cookies'] }, { homeOverride: tmpHome });
    const p2 = clearManagedBrowserData({ profileId: 'default', scopes: ['history'] }, { homeOverride: tmpHome });
    const [r1, r2] = await Promise.allSettled([p1, p2]);
    assert.equal(r1.status, 'fulfilled', '首次清理应成功完成');
    assert.equal(r2.status, 'rejected', '并发第二次清理须被 clearing 互斥锁拦截');
    assert.equal(r2.reason?.status, 409);
    assert.equal(r2.reason?.code, 'MB_PROFILE_LOCK_CONFLICT');
  });

  // 父目录 ~/.claude-gui 为符号链接时 assertSafeProfileDirectory 须精确拒返 409 MB_PROFILE_LOCK_CONFLICT
  await withTempDir('r362-parent-symlink-', async (tmpHome) => {
    const realTarget = path.join(tmpHome, 'real-cgui-dir');
    await fsp.mkdir(path.join(realTarget, 'browser-profiles', 'default'), { recursive: true });
    await fsp.symlink(realTarget, path.join(tmpHome, '.claude-gui'));
    const profileDir = path.join(tmpHome, '.claude-gui', 'browser-profiles', 'default');
    assert.throws(
      () => assertSafeProfileDirectory(profileDir, { homeOverride: tmpHome }),
      (e) => e?.status === 409 && e?.code === 'MB_PROFILE_LOCK_CONFLICT',
      '~/.claude-gui 父目录为软链时须抛出 409 MB_PROFILE_LOCK_CONFLICT',
    );
  });

  // Windows ENOTEMPTY 已加入 CLEAR_RETRYABLE_CODES，且无 tabSessionId 清 cache 抛 409、finally 崩溃清理完备
  const ctrlSrc = fs.readFileSync(path.join(ROOT, 'server/services/managed-browser-controller.js'), 'utf8');
  assert.ok(/CLEAR_RETRYABLE_CODES\s*=\s*new Set\(\[[^\]]*'ENOTEMPTY'/.test(ctrlSrc), 'CLEAR_RETRYABLE_CODES 须包含 ENOTEMPTY');
  assert.ok(ctrlSrc.includes("scopes.includes('cache') && !tabSessionId"), '运行态无 tabSessionId 清 cache 须拒绝假成功');
  assert.ok(ctrlSrc.includes("canvasBridge?.onInstanceClosed?.(prevProfileId, 'crashed')"), 'clearManagedBrowserData finally 须处理清理期崩溃状态机');
});

// ── 10. R1 审计回归：非 Omnibox 控制符拦截、cgui:composer-fill 协议、1A sensitive/32 KiB 截断与前端安全约束 ──
await check('11. 非 Omnibox 控制符拦截、cgui:composer-fill 协议、1A 评论 sensitive/32 KiB 截断、mb-embed-canvas-btn 与凭证明细收口', () => {
  // 1) normalizeUnifiedBrowserInput 不吞 \t/\n/\r/\uFEFF/\u202e 且交 classifyBrowserUrl 拦截为 MB_URL_FORBIDDEN
  const ctrlVectors = [
    '\thttps://example.com/',
    '\nhttps://example.com/',
    'https://example.com/\r',
    '\uFEFFhttps://example.com/',
    'example.com\u202e/path',
    'java\tscript:alert(1)',
  ];
  for (const vec of ctrlVectors) {
    const norm = normalizeUnifiedBrowserInput(vec);
    assert.equal(norm, vec, `normalizeUnifiedBrowserInput 不得吞掉控制符/BiDi 或补全协议: ${JSON.stringify(vec)}`);
    const cls = classifyBrowserUrl(norm, { mode: 'auto', allowAboutBlank: false });
    assert.equal(cls.ok, false, `classifyBrowserUrl 须拦截 ${JSON.stringify(vec)}`);
    assert.equal(cls.code, 'MB_URL_FORBIDDEN');
  }

  // 2) 全仓浏览器相关组件严禁残留错误事件名 cgui:fill-composer，必须统一走 cgui:composer-fill 与主区输入框前置校验
  const panelSrc = fs.readFileSync(path.join(ROOT, 'client/src/components/WorkBrowserPanel.jsx'), 'utf8');
  const tabSrc = fs.readFileSync(path.join(ROOT, 'client/src/components/BrowserSettingsTab.jsx'), 'utf8');
  const overlaySrc = fs.readFileSync(path.join(ROOT, 'client/src/components/BrowserAnnotationOverlay.jsx'), 'utf8');
  const toolbarSrc = fs.readFileSync(path.join(ROOT, 'client/src/components/BrowserToolbar.jsx'), 'utf8');
  const apiSrc = fs.readFileSync(path.join(ROOT, 'client/src/utils/managedBrowserApi.js'), 'utf8');

  assert.equal(panelSrc.includes('cgui:fill-composer'), false, 'WorkBrowserPanel 不得使用错误事件名 cgui:fill-composer');
  assert.equal(tabSrc.includes('cgui:fill-composer'), false, 'BrowserSettingsTab 不得使用错误事件名 cgui:fill-composer');
  assert.ok(overlaySrc.includes("new CustomEvent('cgui:composer-fill'"), 'BrowserAnnotationOverlay 须派发真事件 cgui:composer-fill');
  assert.ok(panelSrc.includes('[data-cgui="composer-input"], [data-cgui="home-input"]'), 'WorkBrowserPanel 回填前须校验主对话输入框存在');
  assert.ok(tabSrc.includes('[data-cgui="composer-input"], [data-cgui="home-input"]'), 'BrowserSettingsTab 回填前须校验主对话输入框存在');
  assert.ok(tabSrc.includes('dispatchComposerFillWithReceipt') && tabSrc.includes('getFocusedSessionSnapshot'), 'BrowserSettingsTab 须复用 BrowserAnnotationOverlay 回执工具');

  // 3) 1A 评论 sensitive 脱敏字段、url 兜底与 32 KiB 二分截断守卫、mb-embed-canvas-btn 锚点
  assert.ok(panelSrc.includes('sensitive: Boolean(it.sensitive)'), 'toManagedAnnotationPayloadItem 须保留 sensitive 字段');
  assert.ok(panelSrc.includes("url: it.url || 'about:blank'"), 'toManagedAnnotationPayloadItem 须保留 about:blank 兜底');
  assert.ok(panelSrc.includes('内容已按 32 KiB 上限截断'), 'buildLocalFallbackPrompt 须恢复 32 KiB 截断守卫');
  assert.ok(panelSrc.includes('data-testid="mb-embed-canvas-btn"'), '独立窗口模式卡须保留 data-testid="mb-embed-canvas-btn"');

  // 4) BrowserToolbar 捕获阶段 Esc（原生 DOM 监听器）使用 e.stopImmediatePropagation 且含 fixedCalibration --ui-zoom 标定
  const escFnMatch = toolbarSrc.match(/const onUrlEsc = \(e\) => \{[\s\S]*?window\.addEventListener\('keydown', onUrlEsc, true\);/);
  assert.ok(escFnMatch, '未找到 BrowserToolbar onUrlEsc 捕获监听定义');
  assert.equal(escFnMatch[0].includes('e.nativeEvent?.stopImmediatePropagation'), false, '原生 DOM keydown 监听 onUrlEsc 不得误用 e.nativeEvent');
  assert.ok(escFnMatch[0].includes('e.stopImmediatePropagation?.()'), 'BrowserToolbar 捕获 Esc 须调用 e.stopImmediatePropagation?.()');
  assert.ok(toolbarSrc.includes('fixedCalibration'), 'BrowserToolbar 建议浮层定位须使用 fixedCalibration 适配 --ui-zoom');

  // 5) BrowserSettingsTab 门禁单一真源与 managedBrowserApi 凭证最小暴露
  assert.equal(tabSrc.includes('propIsLocal'), false, 'BrowserSettingsTab 门禁须单一收敛至 store.remoteAuth');
  assert.ok(apiSrc.includes("url.startsWith('/api/managed-browser/')"), 'managedBrowserApi 默认仅向 /api/managed-browser/* 附带 X-CGUI-Grant-Token');
});

console.log(`\ncheck-r362-browser-ux-redesign: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
