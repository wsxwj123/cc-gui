#!/usr/bin/env node
// r327 单元测试：覆盖 URL 脱敏、纯流式真背压 TAR 安全解包、精确白名单与混合 DNS 阻断、
// 渠道隔离、二进制架构校验、磁盘预检、官方登录脚本加固、单真值激活与三态幂等卸载。
// Run: node tests/unit/check-r327-cli-installer.mjs
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';

const REAL_HOME = process.env.HOME;
const REAL_PROFILE = process.env.USERPROFILE;
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r327-unit-'));
process.env.HOME = tmpRoot;
process.env.USERPROFILE = tmpRoot;

const { stripUrlCredentialsAndQuery, sanitizeErrorText } = await import('../../server/utils/cli-url-sanitize.js');
const {
  ArchiveError,
  extractTarStreamSafely,
  extractTarGzFileSafely,
  parseTarOctal,
  parsePaxRecords,
} = await import('../../server/utils/safe-archive.js');
const {
  ALLOWED_SOURCES,
  BUILTIN_SOURCES,
  _resetCliInstallerForTest,
  activateManaged,
  buildCandidateSourceList,
  checkDiskSpaceForManaged,
  createPinnedLookup,
  isBlockedIp,
  parseSriIntegrity,
  uninstallManaged,
  validateInstallRequestBody,
  validateTargetUrl,
  verifyBinaryArchitecture,
} = await import('../../server/services/cli-installer.js');
const {
  buildOfficialLoginScript,
  validateLoginBinaryPath,
} = await import('../../server/routes/cli-installer.js');
const {
  clearClaudeResolverCache,
  resolveClaudeAsync,
  resolveManagedClaude,
  setClaudeOverride,
} = await import('../../server/utils/claude-resolver.js');

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}\n      ${String(err?.message || err).replace(/\n/g, '\n      ')}`);
  }
}

// 构造合法 USTAR TAR 块的工具函数（仅用于生成各类正向与恶意归档夹具）
function tarHeader(name, size, typeflag = '0', { linkname = '', mode = 0o644 } = {}) {
  const hdr = Buffer.alloc(512, 0);
  Buffer.from(name, 'utf8').copy(hdr, 0, 0, 100);
  Buffer.from(mode.toString(8).padStart(7, '0') + '\0', 'ascii').copy(hdr, 100);
  Buffer.from('0000000\0', 'ascii').copy(hdr, 108);
  Buffer.from('0000000\0', 'ascii').copy(hdr, 116);
  Buffer.from(size.toString(8).padStart(11, '0') + '\0', 'ascii').copy(hdr, 124);
  Buffer.from('00000000000\0', 'ascii').copy(hdr, 136);
  hdr.fill(0x20, 148, 156);
  hdr[156] = typeflag.charCodeAt(0);
  if (linkname) Buffer.from(linkname, 'utf8').copy(hdr, 157, 0, 100);
  Buffer.from('ustar\0', 'ascii').copy(hdr, 257);
  Buffer.from('00', 'ascii').copy(hdr, 263);
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += hdr[i];
  Buffer.from(sum.toString(8).padStart(6, '0') + '\0 ', 'ascii').copy(hdr, 148);
  return hdr;
}

function tarBlock(entry) {
  const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data || '');
  const hdr = tarHeader(entry.name, data.length, entry.typeflag || '0', {
    linkname: entry.linkname || '',
    mode: entry.mode ?? 0o644,
  });
  const padLen = (512 - (data.length % 512)) % 512;
  return Buffer.concat([hdr, data, Buffer.alloc(padLen, 0)]);
}

function buildTar(entries) {
  return Buffer.concat([...entries.map(tarBlock), Buffer.alloc(1024, 0)]);
}

function paxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body) + 1;
  while (String(len).length + Buffer.byteLength(body) !== len) {
    len = String(len).length + Buffer.byteLength(body);
  }
  return Buffer.from(`${len}${body}`, 'utf8');
}

console.log('r327 CLI 安装器与开箱向导核心单测');

try {
  // ── 1. URL 脱敏与错误清洗 ─────────────────────────────────────────────────
  await test('stripUrlCredentialsAndQuery 剥离 user:pass@、?query、#hash', () => {
    assert.equal(
      stripUrlCredentialsAndQuery('https://user:s3cr3t@registry.npmmirror.com/pkg?token=abc#frag'),
      'https://registry.npmmirror.com/pkg',
    );
    const agg = new AggregateError(
      [new Error('failed http://u:p@127.0.0.1:7897/x?key=secret')],
      'outer Bearer tok_1234567890 sk-1234567890abcdef',
    );
    const cleaned = sanitizeErrorText(agg, { secrets: ['TOP_SECRET_KEY'] });
    assert.equal(cleaned.includes('s3cr3t'), false);
    assert.equal(cleaned.includes('u:p@'), false);
    assert.equal(cleaned.includes('key=secret'), false);
    assert.equal(cleaned.includes('tok_1234567890'), false);
    assert.equal(cleaned.includes('sk-1234567890abcdef'), false);
  });

  // ── 2. 真背压纯流式解包：PAX / GNU LongName / fileFilter ─────────────────
  await test('extractTarStreamSafely 支持 PAX(x/g) + GNU LongName(L) 并按 fileFilter 仅提取白名单', async () => {
    const outDir = path.join(tmpRoot, 'tar-ok');
    fs.mkdirSync(outDir, { recursive: true });
    const longPath = 'package/' + 'a'.repeat(110) + '.txt';
    const paxData = paxRecord('path', 'package/claude');
    const tarBuf = buildTar([
      { name: 'PaxHeader/claude', typeflag: 'x', data: paxData },
      { name: 'package/short', typeflag: '0', data: Buffer.from('BIN_DATA') },
      { name: '././@LongLink', typeflag: 'L', data: Buffer.from(longPath + '\0') },
      { name: 'package/trunc', typeflag: '0', data: Buffer.from('IGNORED_BY_FILTER') },
      { name: 'package/package.json', typeflag: '0', data: Buffer.from('{"name":"pkg","version":"2.1.358"}') },
    ]);
    const tgzPath = path.join(tmpRoot, 'ok.tgz');
    fs.writeFileSync(tgzPath, zlib.gzipSync(tarBuf));

    await extractTarGzFileSafely(tgzPath, outDir, {
      maxExtractedBytes: 1024 * 1024,
      maxEntries: 64,
      fileFilter: (p) => (p === 'package/claude' ? 'claude' : (p === 'package/package.json' ? 'package.json' : false)),
    });
    assert.equal(fs.readFileSync(path.join(outDir, 'claude'), 'utf8'), 'BIN_DATA');
    assert.equal(fs.readFileSync(path.join(outDir, 'package.json'), 'utf8'), '{"name":"pkg","version":"2.1.358"}');
    assert.deepEqual(fs.readdirSync(outDir).sort(), ['claude', 'package.json']);
  });

  await test('extractTarStreamSafely 严格拒绝软链/硬链接/FIFO/稀疏/路径穿越/ADS/保留名/碰撞/超大元数据/炸弹', async () => {
    const badCases = [
      ['软链', buildTar([{ name: 'package/link', typeflag: '2', linkname: '../etc/passwd' }]), 'ARCHIVE_UNSAFE'],
      ['硬链接', buildTar([{ name: 'package/hard', typeflag: '1', linkname: 'package/claude' }]), 'ARCHIVE_UNSAFE'],
      ['FIFO', buildTar([{ name: 'package/fifo', typeflag: '6' }]), 'ARCHIVE_UNSAFE'],
      ['字符设备', buildTar([{ name: 'package/dev', typeflag: '3' }]), 'ARCHIVE_UNSAFE'],
      ['稀疏文件', buildTar([{ name: 'package/sp', typeflag: 'S' }]), 'ARCHIVE_UNSAFE'],
      ['路径穿越', buildTar([{ name: '../escape', typeflag: '0', data: 'x' }]), 'ARCHIVE_UNSAFE'],
      ['绝对路径', buildTar([{ name: '/etc/evil', typeflag: '0', data: 'x' }]), 'ARCHIVE_UNSAFE'],
      ['NTFS ADS', buildTar([{ name: 'package/a:stream', typeflag: '0', data: 'x' }]), 'ARCHIVE_UNSAFE'],
      ['Win保留名', buildTar([{ name: 'package/CON.txt', typeflag: '0', data: 'x' }]), 'ARCHIVE_UNSAFE'],
      ['大小写碰撞', buildTar([
        { name: 'package/Claude', typeflag: '0', data: '1' },
        { name: 'package/claude', typeflag: '0', data: '2' },
      ]), 'ARCHIVE_UNSAFE'],
      ['超大 GNU LongName (>4KiB)', buildTar([
        { name: '././@LongLink', typeflag: 'L', data: Buffer.alloc(5000, 0x61) },
        { name: 'package/x', typeflag: '0', data: '1' },
      ]), 'ARCHIVE_UNSAFE'],
      ['超大 PAX (>64KiB)', buildTar([
        { name: 'PaxHeader/x', typeflag: 'x', data: Buffer.alloc(70 * 1024, 0x61) },
        { name: 'package/x', typeflag: '0', data: '1' },
      ]), 'ARCHIVE_UNSAFE'],
      ['超解压上限炸弹', buildTar([
        { name: 'package/big', typeflag: '0', data: Buffer.alloc(2048, 0x41) },
      ]), 'ARCHIVE_TOO_LARGE'],
    ];

    for (const [label, buf, expectedCode] of badCases) {
      const dir = path.join(tmpRoot, 'bad-' + crypto.randomBytes(3).toString('hex'));
      fs.mkdirSync(dir, { recursive: true });
      await assert.rejects(
        () => extractTarStreamSafely(Readable.from([buf]), dir, { maxExtractedBytes: 1024, maxEntries: 64 }),
        (err) => err instanceof ArchiveError && err.code === expectedCode,
        `应拦截 ${label} 并返回 ${expectedCode}`,
      );
    }
  });

  // ── 3. IPv4 / IPv6 / IPv4-mapped / NAT64 阻断与混合 DNS 整组拒绝 ─────────
  await test('isBlockedIp 封堵全部非公网 IPv4/IPv6/NAT64/IPv4-mapped，Clash TUN 仅白名单受控放行', () => {
    for (const bad of [
      '0.0.0.1', '10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.169.254',
      '172.16.0.1', '192.168.1.1', '224.0.0.1', '240.0.0.1',
      '::', '::1', 'fc00::1', 'fd12::1', 'fe80::1', 'ff02::1',
      '64:ff9b::169.254.169.254', '::ffff:127.0.0.1', '::ffff:169.254.169.254',
      '::ffff:7f00:1', '::ffff:a9fe:a9fe',
    ]) {
      assert.equal(isBlockedIp(bad), true, `应阻断 ${bad}`);
    }
    assert.equal(isBlockedIp('1.1.1.1'), false);
    assert.equal(isBlockedIp('2606:4700:4700::1111'), false);
    assert.equal(isBlockedIp('198.18.0.1', { allowClashTunFakeIp: false }), true);
    assert.equal(isBlockedIp('198.18.0.1', { allowClashTunFakeIp: true }), false);
  });

  await test('createPinnedLookup 混合 DNS 含任一私网即整组拒绝，兼容 options.all', async () => {
    const hosts = new Set(['registry.npmmirror.com']);
    const mixedLookup = createPinnedLookup(hosts, async () => [
      { address: '1.1.1.1', family: 4 },
      { address: '169.254.169.254', family: 4 },
    ]);
    await new Promise((resolve) => {
      mixedLookup('registry.npmmirror.com', { all: true }, (err) => {
        assert.ok(err && err.code === 'REDIRECT_BLOCKED', '混合 DNS 必须整组拒绝');
        resolve();
      });
    });

    const okLookup = createPinnedLookup(hosts, async () => [
      { address: '1.1.1.1', family: 4 },
      { address: '8.8.8.8', family: 4 },
    ]);
    await new Promise((resolve, reject) => {
      okLookup('registry.npmmirror.com', { all: true }, (err, list) => {
        if (err) return reject(err);
        assert.equal(Array.isArray(list) && list.length === 2, true);
        resolve();
      });
    });
  });

  // ── 4. 精确域名白名单、封闭源参数与渠道隔离 ──────────────────────────────
  await test('validateTargetUrl 严格执行 HTTPS + 443 + 无凭据 + 精确域名白名单', () => {
    const allowed = new Set(['registry.npmmirror.com', 'cdn.npmmirror.com']);
    assert.doesNotThrow(() => validateTargetUrl('https://cdn.npmmirror.com/a.tgz', allowed));
    for (const bad of [
      'http://cdn.npmmirror.com/a.tgz',
      'https://cdn.npmmirror.com:8443/a.tgz',
      'https://u:p@cdn.npmmirror.com/a.tgz',
      'https://evil.aliyuncs.com/a.tgz',
      'https://127.0.0.1/a.tgz',
    ]) {
      assert.throws(() => validateTargetUrl(bad, allowed), (e) => e.code === 'REDIRECT_BLOCKED', `应拦截 ${bad}`);
    }
  });

  await test('validateInstallRequestBody 与 buildCandidateSourceList 严格执行封闭源与渠道隔离', async () => {
    assert.equal(ALLOWED_SOURCES.length, 6);
    assert.equal(validateInstallRequestBody({ source: 'evil' }).code, 'INVALID_SOURCE');
    assert.equal(validateInstallRequestBody({ source: 'auto', url: 'https://x.com' }).code, 'INVALID_SOURCE');
    assert.equal(validateInstallRequestBody({ source: 'auto', channel: 'npm' }).code, 'INVALID_SOURCE');
    assert.equal(validateInstallRequestBody({ source: 'auto', version: '../1.0.0' }).code, 'INVALID_VERSION');
    assert.equal(validateInstallRequestBody({ source: 'npmmirror', version: '2.1.358' }).ok, true);

    assert.deepEqual(await buildCandidateSourceList('official-native', true), ['official-native']);
    assert.deepEqual(await buildCandidateSourceList('official-native', false), ['official-native']);
    assert.deepEqual(await buildCandidateSourceList('npmmirror', false), ['npmmirror']);
    const autoList = await buildCandidateSourceList('auto', true);
    assert.equal(autoList.includes('official-native'), false, 'auto 严禁静默切往 official-native');
  });

  // ── 5. 强 SRI 校验、二进制魔数/架构校验与磁盘预检 ─────────────────────────
  await test('parseSriIntegrity 与 verifyBinaryArchitecture（Mach-O/PE/ELF）严格校对', async () => {
    assert.equal(parseSriIntegrity('sha1-abc=').length, 0);
    assert.equal(parseSriIntegrity('sha512-AAAA==').length, 1);

    // 构造最小 Mach-O arm64 / x64 / Fat、PE x64、ELF x64、文本 stub
    const dir = path.join(tmpRoot, 'bin-arch');
    fs.mkdirSync(dir, { recursive: true });

    const macArm = Buffer.alloc(128, 0);
    macArm.writeUInt32BE(0xCFFAEDFE, 0);
    macArm.writeUInt32LE(0x0100000C, 4);
    const macArmPath = path.join(dir, 'mac-arm64');
    fs.writeFileSync(macArmPath, macArm);
    await verifyBinaryArchitecture(macArmPath, { platform: 'darwin', arch: 'arm64' });
    await assert.rejects(
      () => verifyBinaryArchitecture(macArmPath, { platform: 'darwin', arch: 'x64' }),
      (e) => e.code === 'BINARY_INVALID',
    );

    const peX64 = Buffer.alloc(256, 0);
    peX64[0] = 0x4D; peX64[1] = 0x5A;
    peX64.writeUInt32LE(0x80, 60);
    peX64.write('PE\0\0', 0x80, 'ascii');
    peX64.writeUInt16LE(0x8664, 0x84);
    const pePath = path.join(dir, 'win-x64.exe');
    fs.writeFileSync(pePath, peX64);
    await verifyBinaryArchitecture(pePath, { platform: 'win32', arch: 'x64' });
    await assert.rejects(
      () => verifyBinaryArchitecture(pePath, { platform: 'win32', arch: 'arm64' }),
      (e) => e.code === 'BINARY_INVALID',
    );

    const elfX64 = Buffer.alloc(128, 0);
    elfX64.set([0x7F, 0x45, 0x4C, 0x46, 2, 1], 0);
    elfX64.writeUInt16LE(0x003E, 18);
    const elfPath = path.join(dir, 'linux-x64');
    fs.writeFileSync(elfPath, elfX64);
    await verifyBinaryArchitecture(elfPath, { platform: 'linux', arch: 'x64' });

    const textStub = path.join(dir, 'stub');
    fs.writeFileSync(textStub, '#!/bin/sh\necho "2.1.358"\n' + ' '.repeat(100));
    await assert.rejects(
      () => verifyBinaryArchitecture(textStub, { platform: 'darwin', arch: 'arm64' }),
      (e) => e.code === 'BINARY_INVALID',
    );
  });

  await test('checkDiskSpaceForManaged <1GiB 返回 507 INSUFFICIENT_DISK_SPACE', async () => {
    await assert.rejects(
      () => checkDiskSpaceForManaged({ statfsImpl: async () => ({ bavail: 100n, bsize: 4096n }) }),
      (e) => e.code === 'INSUFFICIENT_DISK_SPACE' && e.status === 507,
    );
    await checkDiskSpaceForManaged({ statfsImpl: async () => ({ bavail: 1024n * 1024n, bsize: 4096n }) });
  });

  // ── 6. 官方登录脚本安全校验 ──────────────────────────────────────────────
  await test('官方登录脚本拒绝控制字符/Windows 元字符，并在脚本内全量清环境与自清理', () => {
    assert.equal(validateLoginBinaryPath('/usr/local/bin/claude', 'darwin'), true);
    assert.equal(validateLoginBinaryPath('/tmp/bad\nrm -rf /', 'darwin'), false);
    assert.equal(validateLoginBinaryPath('C:\\Users\\a&calc\\claude.exe', 'win32'), false);
    assert.equal(validateLoginBinaryPath('C:\\Users\\a%TEMP%\\claude.exe', 'win32'), false);

    const sh = buildOfficialLoginScript('/Users/me/claude', { platform: 'darwin' });
    assert.ok(sh.startsWith('#!/bin/sh\nset -f\n'));
    assert.ok(sh.includes('trap \'rm -f "$0"\' EXIT'));
    assert.ok(sh.includes('unset ANTHROPIC_BASE_URL'));
    assert.ok(sh.includes('CLAUDE_CODE_[A-Za-z0-9_]*='));

    const bat = buildOfficialLoginScript('C:\\Users\\me\\claude.exe', { platform: 'win32' });
    assert.ok(bat.includes('chcp 65001 >nul'));
    assert.ok(bat.includes('setlocal DisableDelayedExpansion'));
    assert.ok(bat.includes('set "ANTHROPIC_BASE_URL="'));
    assert.ok(bat.includes('del /f /q "%~f0"'));
  });

  // ── 7. 单真值托管激活与三态幂等卸载 ──────────────────────────────────────
  await test('托管 CLI 单真值激活、外部 override 优先级与三态幂等卸载', async () => {
    _resetCliInstallerForTest();
    // 未安装时请求启用返 404 MANAGED_NOT_INSTALLED
    const notInstalled = await activateManaged({ preferOverSystem: true });
    assert.equal(notInstalled.ok, false);
    assert.equal(notInstalled.status, 404);
    assert.equal(notInstalled.code, 'MANAGED_NOT_INSTALLED');

    // 未安装重复卸载返 removed: false
    const un0 = await uninstallManaged();
    assert.equal(un0.ok, true);
    assert.equal(un0.removed, false);
    assert.equal(un0.pendingCleanup, false);

    // 构造一个合法托管安装
    const binName = process.platform === 'win32' ? 'claude.exe' : 'claude';
    const verDir = path.join(tmpRoot, '.claude-gui', 'cli', 'versions', '2.1.358-a1b2c3d4');
    fs.mkdirSync(verDir, { recursive: true });
    const binPath = path.join(verDir, binName);
    fs.writeFileSync(binPath, '#!/bin/sh\necho "2.1.358 (Claude Code)"\n');
    if (process.platform !== 'win32') fs.chmodSync(binPath, 0o755);
    fs.writeFileSync(
      path.join(tmpRoot, '.claude-gui', 'cli', 'current.json'),
      JSON.stringify({
        schemaVersion: 1,
        version: '2.1.358',
        dirName: '2.1.358-a1b2c3d4',
        platformKey: `${process.platform}-${process.arch}`,
        binaryName: binName,
        source: 'npmmirror',
        preferOverSystem: true,
        installedAt: new Date().toISOString(),
      }),
    );
    clearClaudeResolverCache();

    const managed = resolveManagedClaude();
    assert.ok(managed && managed.version === '2.1.358');

    // 外部手动 override 优先于托管版
    const extBin = path.join(tmpRoot, 'ext-claude');
    fs.writeFileSync(extBin, '#!/bin/sh\necho "2.1.100 (Claude Code)"\n');
    if (process.platform !== 'win32') fs.chmodSync(extBin, 0o755);
    setClaudeOverride(extBin);
    const hitOv = await resolveClaudeAsync({ refresh: true });
    assert.equal(hitOv?.via, 'override');

    // 调用 activateManaged(true) 清除手动覆盖并切回托管版
    const act = await activateManaged({ preferOverSystem: true });
    assert.equal(act.ok, true);
    assert.equal(act.preferOverSystem, true);
    assert.equal(act.activated, true);
    assert.equal(act.effectiveSource, 'managed');

    // 卸载托管版：第一次 removed: true, pendingCleanup: false；第二次 removed: false
    const un1 = await uninstallManaged();
    assert.equal(un1.ok, true);
    assert.equal(un1.removed, true);
    assert.equal(un1.pendingCleanup, false);
    assert.equal(resolveManagedClaude(), null);

    const un2 = await uninstallManaged();
    assert.equal(un2.ok, true);
    assert.equal(un2.removed, false);
    assert.equal(un2.pendingCleanup, false);
  });
} finally {
  _resetCliInstallerForTest();
  process.env.HOME = REAL_HOME;
  if (REAL_PROFILE === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = REAL_PROFILE;
  await fsp.rm(tmpRoot, { recursive: true, force: true });
}

console.log(`\ncheck-r327-cli-installer: ${passed} 通过, ${failed} 失败`);
process.exit(failed ? 1 : 0);
