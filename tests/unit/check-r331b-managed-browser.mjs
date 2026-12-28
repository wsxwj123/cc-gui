#!/usr/bin/env node
// r331b 白盒单元测试：覆盖路径前缀隔离、全形态 IP/NAT64/6to4/端口 0/DNS SSRF 防护、
// ZIP 7 类安全边界（含 bit 3 + POSIX 相对软链合法用例与 6 类恶意向量）、双平台验签解析、
// 1A 评论格式化动态围栏/敏感控件脱敏、独立 MCP 会话令牌校验与裸域地址补全。
// node tests/unit/check-r331b-managed-browser.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  classifyIpAddress,
  validateUrlSyntax,
  checkTargetUrl,
  isManagedBrowserProtectedPath,
  sanitizeSingleLine,
  isSensitiveControlDescriptor,
  makeSafeFence,
  formatAnnotationsPrompt,
  MASKED_SENSITIVE_TEXT,
} from '../../server/utils/managed-browser-guard.js';
import {
  parseRfc4514Subject,
  verifyMacCodesignOutput,
} from '../../server/services/managed-browser-detect.js';
import {
  extractSafeZip,
  loadRuntimeLock,
  startRuntimeDownload,
  validateZipEntryName,
  verifyExtractedExecutable,
  updateCrc32,
} from '../../server/services/managed-browser-downloader.js';
import {
  buildMacFocusJxaScript,
  issueManagedBrowserMcpToken,
  revokeManagedBrowserMcpToken,
  verifyManagedBrowserMcpToken,
} from '../../server/services/managed-browser-controller.js';
import { isProtectedArtifactPath } from '../../server/services/session-artifacts.js';
import { MB_MCP_TOOL_NAMES } from '../../server/services/managed-browser-mcp.js';
import { buildR331bZipVectors } from '../acceptance/r331b-managed-chrome-browser/helpers/zip-fixtures.mjs';
import { normalizeAddressBarUrl } from '../../client/src/utils/managedBrowserApi.js';

let pass = 0;
let fail = 0;
async function check(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    fail += 1;
    console.error(`  ✗ ${name}\n    ${err?.stack || err?.message || err}`);
  }
}

await check('1. 受保护目录前缀判定：未建前/大小写/双斜杠/悬空软链拦截，同前缀兄弟目录放行', () => {
  const tmpHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r331b-unit-home-')));
  try {
    const bp = path.join(tmpHome, '.claude-gui', 'browser-profiles');
    const mb = path.join(tmpHome, '.claude-gui', 'managed-browser');
    const sib1 = path.join(tmpHome, '.claude-gui', 'browser-profiles-sibling', 'ok.txt');
    const sib2 = path.join(tmpHome, '.claude-gui', 'managed-browser-sibling', 'ok.txt');

    assert.equal(isManagedBrowserProtectedPath(bp, { home: tmpHome }), true);
    assert.equal(isManagedBrowserProtectedPath(path.join(bp, 'default', 'Preferences'), { home: tmpHome }), true);
    assert.equal(isManagedBrowserProtectedPath(mb, { home: tmpHome }), true);
    assert.equal(isManagedBrowserProtectedPath(`${tmpHome}//.claude-gui//BROWSER-PROFILES//default`, { home: tmpHome, platform: 'darwin' }), true);
    assert.equal(isManagedBrowserProtectedPath('\\\\?\\C:\\Users\\demo\\.claude-gui\\BROWSER-PROFILES\\default', { home: 'C:\\Users\\demo', platform: 'win32' }), true);
    assert.equal(isManagedBrowserProtectedPath(sib1, { home: tmpHome }), false, '不得误杀 browser-profiles-sibling');
    assert.equal(isManagedBrowserProtectedPath(sib2, { home: tmpHome }), false, '不得误杀 managed-browser-sibling');

    // 悬空软链指向尚未创建的受管目录
    const alias = path.join(tmpHome, 'alias-bp');
    fs.symlinkSync(bp, alias);
    assert.equal(isManagedBrowserProtectedPath(path.join(alias, 'Preferences'), { home: tmpHome }), true);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

await check('2. 全形态 IP/IPv6/NAT64/6to4/端口 0/非法协议 SSRF 防护', async () => {
  assert.equal(classifyIpAddress('127.0.0.1'), 'loopback');
  assert.equal(classifyIpAddress('0177.0.0.1'), 'loopback');
  assert.equal(classifyIpAddress('0x7f000001'), 'loopback');
  assert.equal(classifyIpAddress('127.1'), 'loopback');
  assert.equal(classifyIpAddress('0.0.0.0'), 'unspecified');
  assert.equal(classifyIpAddress('2852039166'), 'metadata'); // 169.254.169.254
  assert.equal(classifyIpAddress('100.100.100.200'), 'metadata');
  assert.equal(classifyIpAddress('fe80::1'), 'metadata');
  assert.equal(classifyIpAddress('fd00:ec2::254'), 'metadata');
  assert.equal(classifyIpAddress('::ffff:127.0.0.1'), 'loopback');
  assert.equal(classifyIpAddress('::127.0.0.1'), 'loopback');
  assert.equal(classifyIpAddress('64:ff9b::169.254.169.254'), 'metadata');
  assert.equal(classifyIpAddress('64:ff9b:1::a9fe:a9fe'), 'metadata');
  assert.equal(classifyIpAddress('2002:7f00:0001::1'), 'loopback');

  for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', 'http://127.0.0.1:0/', 'https://u:p@example.com/', 'https://example.com\\x']) {
    const r = validateUrlSyntax(bad);
    assert.equal(r.ok, false, bad);
    assert.equal(r.code, 'MB_URL_FORBIDDEN');
  }

  // *.localhost 命中受保护端口拦截，合法开发端口放行
  const rBlocked = await checkTargetUrl('http://app.localhost:6677/', { appPort: 6720 });
  assert.equal(rBlocked.ok, false);
  assert.equal(rBlocked.code, 'MB_TARGET_FORBIDDEN');

  const rAllowed = await checkTargetUrl('http://app.localhost:3000/', { appPort: 6720 });
  assert.equal(rAllowed.ok, true);
});

await check('3. 双平台权威验签输出解析（macOS codesign + Windows RFC 4514 RDN）', () => {
  const validChromeStderr = [
    'Executable=/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    'Identifier=com.google.Chrome',
    'Format=app bundle',
    'Authority=Developer ID Application: Google LLC (EQHXZ8M8AV)',
    'Authority=Developer ID Certification Authority',
    'TeamIdentifier=EQHXZ8M8AV',
  ].join('\n');
  assert.equal(verifyMacCodesignOutput(validChromeStderr, 'system-chrome'), true);
  assert.equal(verifyMacCodesignOutput(validChromeStderr.replace('Format=app bundle', 'Format=app bundle with Mach-O universal (x86_64 arm64)'), 'system-chrome'), true);
  assert.equal(verifyMacCodesignOutput(validChromeStderr.replace('Format=app bundle', 'Format=Mach-O thin'), 'system-chrome'), false);
  assert.equal(verifyMacCodesignOutput(validChromeStderr.replace('Google LLC (EQHXZ8M8AV)', 'Evil Corp (BADTEAM123)'), 'system-chrome'), false);

  const rdn = parseRfc4514Subject('CN=Google LLC, O=Google LLC, L=Mountain View, S=California, C=US');
  assert.equal(rdn.CN, 'Google LLC');
  assert.equal(rdn.O, 'Google LLC');
  const quoted = parseRfc4514Subject('CN="Microsoft Corporation", O="Microsoft Corporation"');
  assert.equal(quoted.CN, 'Microsoft Corporation');
});

await check('4. 两趟流式安全 ZIP 解压：合法 bit 3 + 相对软链通过且剥高危位，6 类恶意向量均抛 MB_ARCHIVE_INVALID', async () => {
  assert.throws(() => validateZipEntryName('foo/CON.txt'), /MB_ARCHIVE_INVALID|保留设备名/);
  assert.throws(() => validateZipEntryName('C:evil.exe'), /盘符/);
  assert.throws(() => validateZipEntryName('dir/trailing./a'), /尾点/);
  assert.equal(updateCrc32(Buffer.from('123456789', 'ascii'), 0), 0xcbf43926);

  const vectors = buildR331bZipVectors();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r331b-zip-unit-'));
  try {
    // 合法样本：bit 3 Data Descriptor + 相对软链 + setuid 高危位被剥离
    const okZip = path.join(tmpDir, 'ok.zip');
    const okOut = path.join(tmpDir, 'ok-out');
    fs.writeFileSync(okZip, vectors.validDelayedAndSymlink);
    const res = await extractSafeZip(okZip, okOut);
    assert.ok(res.entriesCount >= 2);
    assert.equal(fs.readFileSync(path.join(okOut, 'chrome-mac-arm64', 'README.txt'), 'utf8'), 'r331b valid data-descriptor entry\n');
    if (process.platform !== 'win32') {
      const linkTarget = fs.readlinkSync(path.join(okOut, 'chrome-mac-arm64', 'link-readme'));
      assert.equal(linkTarget, 'README.txt');
      const mode = fs.statSync(path.join(okOut, 'chrome-mac-arm64', 'README.txt')).mode;
      assert.equal(mode & 0o7000, 0, '必须剥离 setuid/setgid/sticky 高危权限位');
    }

    // 6 类恶意向量全部必须拒绝 MB_ARCHIVE_INVALID
    for (const [name, buf] of [
      ['corruptCrc', vectors.corruptCrc],
      ['encryptedEntry', vectors.encryptedEntry],
      ['windowsReserved', vectors.windowsReserved],
      ['traversalAndBadSymlink', vectors.traversalAndBadSymlink],
      ['unicodeCollision', vectors.unicodeCollision],
      ['zipBomb', vectors.zipBomb],
    ]) {
      const zPath = path.join(tmpDir, `${name}.zip`);
      const oDir = path.join(tmpDir, `out-${name}`);
      fs.writeFileSync(zPath, buf);
      await assert.rejects(
        () => extractSafeZip(zPath, oDir),
        (err) => err?.code === 'MB_ARCHIVE_INVALID',
        `恶意向量 ${name} 必须抛 MB_ARCHIVE_INVALID`,
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await check('5. 1A 评论敏感脱敏、动态反引号围栏、文本清洗、MCP 令牌等长比对与裸域地址补全', () => {
  assert.equal(sanitizeSingleLine('a\u200b\u202e\nb\x07c', 20), 'a bc');
  assert.equal(isSensitiveControlDescriptor({ selector: 'input[type="password"]#p' }), true);
  assert.equal(isSensitiveControlDescriptor({ elementLabel: '验证码输入框' }), true);
  assert.equal(isSensitiveControlDescriptor({ selector: 'p#intro', elementLabel: '正文段落' }), false);

  assert.equal(makeSafeFence('no ticks'), '```');
  assert.equal(makeSafeFence('has ``` three ticks'), '````');

  const formatted = formatAnnotationsPrompt({
    headerNote: '优先修复',
    items: [{
      kind: 'element',
      title: '测试页',
      url: 'https://example.com/a',
      selector: 'input[type="password"]#pwd',
      elementLabel: '密码框',
      snippet: 'TOP_SECRET_SHOULD_MASK',
      comment: '修复对齐',
    }],
  });
  assert.equal(formatted.promptText.includes('TOP_SECRET_SHOULD_MASK'), false);
  assert.equal(formatted.promptText.includes(MASKED_SENSITIVE_TEXT), true);

  // MCP 会话令牌签发、常量时间校验、不等长不抛 RangeError 及吊销
  const tok = issueManagedBrowserMcpToken('sess-1');
  assert.equal(verifyManagedBrowserMcpToken(tok)?.sessionId, 'sess-1');
  assert.equal(verifyManagedBrowserMcpToken('short-bad-token'), null);
  assert.equal(verifyManagedBrowserMcpToken(`${tok}extra`), null);
  revokeManagedBrowserMcpToken('sess-1');
  assert.equal(verifyManagedBrowserMcpToken(tok), null);
  assert.equal(MB_MCP_TOOL_NAMES.length, 9);

  // 地址栏裸域自动补 https://
  assert.equal(normalizeAddressBarUrl('example.com'), 'https://example.com');
  assert.equal(normalizeAddressBarUrl('http://localhost:3000'), 'http://localhost:3000');
  assert.equal(normalizeAddressBarUrl('about:blank'), 'about:blank');
});

await check('6. 锁文件 4 平台真实 SHA-256 与 size 验证 + 激活前可执行文件强校验', () => {
  const lock = loadRuntimeLock();
  assert.ok(lock && lock.platforms, '锁文件须可解析');
  const expected = {
    'mac-arm64': { size: 158718948, sha256: 'e6f79adde7a246c4569d5008c551e1ff36a756f4eb13bd9d6987a29512c49dcc' },
    'mac-x64': { size: 166681113, sha256: '949f46e9fd58b96a3c5fc436dde9b4aa04e683258a83867d6f0ec8abb58537ec' },
    win64: { size: 166384933, sha256: '0bcaca111582ad41040010690e45bf31b784f521dc7c82ef022081cab6aa8110' },
    linux64: { size: 169538784, sha256: 'bf406b6de491825f7db9d4b635b9ba56a8e8b6e60fac130382f561bb62f12d7e' },
  };
  for (const [k, exp] of Object.entries(expected)) {
    const ent = lock.platforms[k];
    assert.ok(ent, `缺少平台 ${k}`);
    assert.equal(ent.size, exp.size, `${k} size 须精确一致`);
    assert.equal(ent.sha256, exp.sha256, `${k} sha256 须为实测真实哈希`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r331b-exec-unit-'));
  try {
    const binRel = 'chrome-bin/chrome';
    const binFull = path.join(tmpDir, 'chrome-bin', 'chrome');
    fs.mkdirSync(path.dirname(binFull), { recursive: true });
    fs.writeFileSync(binFull, '#!/bin/sh\nexit 0\n', { mode: 0o644 });
    const resolved = verifyExtractedExecutable(tmpDir, binRel);
    assert.ok(resolved.endsWith(path.join('chrome-bin', 'chrome')));
    if (process.platform !== 'win32') {
      assert.ok((fs.statSync(resolved).mode & 0o111) !== 0, 'POSIX 缺失执行位应自动补齐');
    }

    // 缺失可执行文件或为软链均须抛 MB_ARCHIVE_INVALID
    assert.throws(() => verifyExtractedExecutable(tmpDir, 'chrome-bin/missing'), (e) => e?.code === 'MB_ARCHIVE_INVALID');
    const symExec = path.join(tmpDir, 'chrome-bin', 'sym-chrome');
    fs.symlinkSync('chrome', symExec);
    assert.throws(() => verifyExtractedExecutable(tmpDir, 'chrome-bin/sym-chrome'), (e) => e?.code === 'MB_ARCHIVE_INVALID');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await check('7. SSRF 扩展（NAT64 /48、SIIT ::ffff:0:0:0/96、Teredo 2001::/32、fe80..febf、ws/wss）与 Windows 设备/UNC/循环软链隔离', async () => {
  assert.equal(classifyIpAddress('64:ff9b:1::1:2'), 'metadata');
  assert.equal(classifyIpAddress('64:ff9b:1:abcd::1'), 'metadata');
  assert.equal(classifyIpAddress('::ffff:0:127.0.0.1'), 'loopback');
  assert.equal(classifyIpAddress('::ffff:0:169.254.169.254'), 'metadata');
  assert.equal(classifyIpAddress('2001:0000:4136:e378:8000:63bf:3fff:fdd2'), 'metadata');
  assert.equal(classifyIpAddress('febf::1'), 'metadata');

  // allowWs 子资源模式允许 wss:// 但拦截 ws:// 指向受保护端口
  const wsBlocked = await checkTargetUrl('ws://127.0.0.1:8788/v1', { appPort: 6720, allowWs: true });
  assert.equal(wsBlocked.ok, false);
  assert.equal(wsBlocked.code, 'MB_TARGET_FORBIDDEN');
  const wsDisallowedNav = validateUrlSyntax('ws://127.0.0.1:3000/', { allowWs: false });
  assert.equal(wsDisallowedNav.ok, false);

  // Windows 设备前缀与 UNC 拒绝 + session-artifacts 受管目录保护
  assert.equal(isManagedBrowserProtectedPath('\\\\.\\PhysicalDrive0', { home: 'C:\\Users\\demo', platform: 'win32' }), true);
  assert.equal(isManagedBrowserProtectedPath('\\\\server\\share\\file.txt', { home: 'C:\\Users\\demo', platform: 'win32' }), true);

  const tmpHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r331b-loop-home-')));
  try {
    assert.equal(isProtectedArtifactPath(path.join(tmpHome, '.claude-gui', 'browser-profiles', 'default', 'Preferences'), null, { home: tmpHome }), true);
    assert.equal(isProtectedArtifactPath(path.join(tmpHome, '.claude-gui', 'managed-browser', 'current'), null, { home: tmpHome }), true);
    // 循环软链 Fail-Closed
    const loopA = path.join(tmpHome, 'loopA');
    const loopB = path.join(tmpHome, 'loopB');
    fs.symlinkSync(loopB, loopA);
    fs.symlinkSync(loopA, loopB);
    assert.equal(isManagedBrowserProtectedPath(path.join(loopA, 'x'), { home: tmpHome }), true);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

await check('8. 下载器并发抢占 TOCTOU 锁、macOS JXA stdout 聚焦格式、SQLite PRAGMA 与前端 1A 划选/脱敏/回填源码守卫', async () => {
  // 并发调用 startRuntimeDownload 必有一个在同步锁阶段被拒 409 MB_DOWNLOAD_IN_PROGRESS
  const tmpHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r331b-dlrace-')));
  try {
    const [r1, r2] = await Promise.allSettled([
      startRuntimeDownload({ source: 'auto', homeOverride: tmpHome }),
      startRuntimeDownload({ source: 'auto', homeOverride: tmpHome }),
    ]);
    const codes = [r1, r2].map((r) => (r.status === 'rejected' ? r.reason?.code : 'OK'));
    assert.ok(codes.includes('MB_DOWNLOAD_IN_PROGRESS'), `并发 startRuntimeDownload 必须同步拦截其中一个为 MB_DOWNLOAD_IN_PROGRESS，实际: ${JSON.stringify(codes)}`);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }

  // macOS JXA 绝不使用写 stderr 的 console.log，改由末行表达式返回 stdout
  const jxa = buildMacFocusJxaScript();
  assert.equal(jxa.includes('console.log'), false, 'JXA 脚本不得使用 console.log');
  assert.ok(jxa.includes('OTHER_SPACE') && jxa.includes('return "OK"'));

  // 源码守卫：SQLite 只读 PRAGMA + 前端移除裸 textarea 兜底 + 保留 pendingCapture 划选正文 + 隔离世界无固定 DOM ID
  const importSrc = fs.readFileSync(path.resolve('server/services/managed-browser-import.js'), 'utf8');
  assert.ok(importSrc.includes('PRAGMA query_only = ON; PRAGMA trusted_schema = OFF;'));
  const ctrlSrc = fs.readFileSync(path.resolve('server/services/managed-browser-controller.js'), 'utf8');
  assert.equal(ctrlSrc.includes('__cgui_mb_annot_host'), false, '隔离世界不得使用固定 DOM ID');
  const panelSrc = fs.readFileSync(path.resolve('client/src/components/WorkBrowserPanel.jsx'), 'utf8');
  assert.equal(panelSrc.includes('[data-cgui="home-input"], textarea'), false, 'dispatchComposerFillVerified 不得包含裸 textarea 兜底');
  assert.ok(panelSrc.includes('pendingCapture?.snippet'), 'submitSidebarComment 必须保留采集到的真实划选正文');
});

console.log(`\ncheck-r331b-managed-browser: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
