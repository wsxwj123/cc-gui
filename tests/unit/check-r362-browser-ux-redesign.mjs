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
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
import { isAbsoluteLocalOnlyEndpoint } from '../../server/services/local-only-gate.js';
import {
  buildDevServerCandidates,
  probeLoopbackDevServerPort,
} from '../../server/routes/web-preview.js';
import {
  BROWSER_DATA_CLEAR_WHITELIST,
  clearProfileDataOnDisk,
} from '../../server/services/managed-browser-controller.js';
import {
  buildSearchUrl,
  classifyBrowserUrl,
  resolveOmniboxInput,
} from '../../client/src/utils/browserUrlRouter.js';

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

// ── 7. 公网门禁与设置中心 6 组 18 项静态不变量 ──────────────────────────────
await check('8. 公网 LOCAL_ONLY 门禁、index.js 跳过 25 MiB 解析器与设置中心精确 6 组 18 项不变量', () => {
  assert.equal(isAbsoluteLocalOnlyEndpoint('GET', '/api/prefs/browser'), true);
  assert.equal(isAbsoluteLocalOnlyEndpoint('PUT', '/api/prefs/browser'), true);

  const indexSrc = fs.readFileSync(path.join(ROOT, 'server/index.js'), 'utf8');
  assert.ok(indexSrc.includes("matchesApiPrefix(req, '/api/prefs/browser')"), 'server/index.js 须跳过 /api/prefs/browser 的全局 25 MiB 解析器');

  const settingsSrc = fs.readFileSync(path.join(ROOT, 'client/src/components/SettingsPanel.jsx'), 'utf8');
  const groupsMatch = settingsSrc.match(/export const SETTINGS_GROUPS = Object\.freeze\(\[([\s\S]*?)\]\);/);
  assert.ok(groupsMatch, '未找到 SETTINGS_GROUPS 定义');
  const groupIds = [...groupsMatch[1].matchAll(/^\s*id:\s*'([^']+)'/gm)].map((m) => m[1]);
  const itemIds = [...groupsMatch[1].matchAll(/\{\s*id:\s*'([^']+)',\s*label:[^}\n]+icon:/g)].map((m) => m[1]);
  assert.equal(groupIds.length, 6, `应精确为 6 组，实得 ${groupIds.length}`);
  assert.equal(itemIds.length, 18, `应精确为 18 项，实得 ${itemIds.length}`);
  const extIdx = itemIds.indexOf('extensions');
  const browserIdx = itemIds.indexOf('browser');
  const compIdx = itemIds.indexOf('computer');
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

console.log(`\ncheck-r362-browser-ux-redesign: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
