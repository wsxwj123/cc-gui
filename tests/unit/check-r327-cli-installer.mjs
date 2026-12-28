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
  verifyTarHeaderChecksum,
} = await import('../../server/utils/safe-archive.js');
const {
  ALLOWED_SOURCES,
  BUILTIN_SOURCES,
  _resetCliInstallerForTest,
  activateManaged,
  attachSseStream,
  buildCandidateSourceList,
  cancelInstall,
  checkDiskSpaceForManaged,
  createPinnedLookup,
  getCurrentJobSnapshot,
  isBlockedIp,
  normalizeProxyUrl,
  parseSriIntegrity,
  readResponseTextBounded,
  setExternalUpdateRunningChecker,
  setLiveProxyDetector,
  startInstall,
  uninstallManaged,
  validateInstallRequestBody,
  validateTargetUrl,
  verifyBinaryArchitecture,
} = await import('../../server/services/cli-installer.js');
const {
  buildOfficialLoginScript,
  checkLocalSameOriginHeaders,
  cliInstallerBodyErrorHandler,
  isProtectedLocalOnlyRoute,
  isStrictJsonContentType,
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
    assert.ok(sh.includes('^(ANTHROPIC|CLAUDE_CODE|CLAUDE_AGENT)_[A-Za-z0-9_]*='));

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
    assert.equal(getCurrentJobSnapshot().status, 'idle');

    const un2 = await uninstallManaged();
    assert.equal(un2.ok, true);
    assert.equal(un2.removed, false);
    assert.equal(un2.pendingCleanup, false);
  });

  // ── 8. R1 F1: 流式受限读体（体积上限 + 停滞超时 + 主动中止） ──────────────
  await test('F1: readResponseTextBounded 严格执行体积上限、停滞超时并触发 abortRequest', async () => {
    // 正常流
    const okRes = {
      body: new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode('hello '));
          c.enqueue(new TextEncoder().encode('world'));
          c.close();
        },
      }),
    };
    const okTxt = await readResponseTextBounded(okRes, { maxBytes: 64, timeoutMs: 1000 });
    assert.equal(okTxt, 'hello world');

    // 超限流
    let abortedOver = false;
    const overRes = {
      body: new ReadableStream({
        pull(c) {
          c.enqueue(new Uint8Array(40));
        },
      }),
    };
    await assert.rejects(
      () => readResponseTextBounded(overRes, {
        maxBytes: 64,
        timeoutMs: 1000,
        abortRequest: () => { abortedOver = true; },
      }),
      (e) => e.code === 'ARCHIVE_TOO_LARGE',
    );
    assert.equal(abortedOver, true, '超限时必须触发 abortRequest 切断底层连接');

    // 停滞超时流
    let abortedStall = false;
    const stallRes = {
      body: new ReadableStream({
        start() {},
      }),
    };
    await assert.rejects(
      () => readResponseTextBounded(stallRes, {
        maxBytes: 1024,
        timeoutMs: 60,
        abortRequest: () => { abortedStall = true; },
      }),
      (e) => e.code === 'NETWORK_TIMEOUT',
    );
    assert.equal(abortedStall, true, '读体超时必须触发 abortRequest 切断底层连接');
  });

  // ── 9. R1 F2/M3: TAR 空目录炸弹、0 字节扩展头、globalPax、校验和与 fileFilter ──
  await test('F2/M3: TAR 拦截空目录炸弹、0B 扩展头炸弹、globalPax 敏感键、坏校验和与 fileFilter 越界', async () => {
    // 65 个空目录超 maxEntries: 64
    const dirEntries = [];
    for (let i = 0; i < 65; i += 1) {
      dirEntries.push({ name: `d${i}/`, typeflag: '5', data: '' });
    }
    const dirTar = buildTar(dirEntries);
    await assert.rejects(
      () => extractTarStreamSafely(Readable.from([dirTar]), path.join(tmpRoot, 'dir-bomb'), { maxEntries: 64 }),
      (e) => e instanceof ArchiveError && e.code === 'ARCHIVE_TOO_LARGE',
      '65 个空目录必须触发 ARCHIVE_TOO_LARGE',
    );

    // 129 个 0 字节 PAX 扩展头超默认 maxMetaBlocks: 128
    const zeroMetaEntries = [];
    for (let i = 0; i < 129; i += 1) {
      zeroMetaEntries.push({ name: `pax-${i}`, typeflag: 'x', data: '' });
    }
    zeroMetaEntries.push({ name: 'a.txt', typeflag: '0', data: 'ok' });
    const metaTar = buildTar(zeroMetaEntries);
    await assert.rejects(
      () => extractTarStreamSafely(Readable.from([metaTar]), path.join(tmpRoot, 'meta-bomb')),
      (e) => e instanceof ArchiveError && e.code === 'ARCHIVE_UNSAFE',
      '超限 0 字节扩展头必须触发 ARCHIVE_UNSAFE',
    );

    // globalPax ('g') 禁止携带 path/linkpath/size
    const gpPayload = '16 path=evil.txt\n';
    const gpTar = buildTar([
      { name: 'pax-global', typeflag: 'g', data: gpPayload },
      { name: 'normal.txt', typeflag: '0', data: 'hi' },
    ]);
    await assert.rejects(
      () => extractTarStreamSafely(Readable.from([gpTar]), path.join(tmpRoot, 'gp-evil')),
      (e) => e instanceof ArchiveError && e.code === 'ARCHIVE_UNSAFE',
      'globalPax 含 path 必须拒绝',
    );

    // 篡改 USTAR 校验和 1 字节
    const badCsumTar = Buffer.from(buildTar([{ name: 'good.txt', typeflag: '0', data: 'abc' }]));
    assert.doesNotThrow(() => verifyTarHeaderChecksum(badCsumTar.subarray(0, 512)));
    badCsumTar[10] ^= 0x01;
    assert.throws(
      () => verifyTarHeaderChecksum(badCsumTar.subarray(0, 512)),
      (e) => e instanceof ArchiveError && e.code === 'ARCHIVE_UNSAFE',
    );
    await assert.rejects(
      () => extractTarStreamSafely(Readable.from([badCsumTar]), path.join(tmpRoot, 'bad-csum')),
      (e) => e instanceof ArchiveError && e.code === 'ARCHIVE_UNSAFE',
      '损坏校验和必须拒绝',
    );

    // fileFilter 返回逃逸路径被二次校验拦截
    const okTar = buildTar([{ name: 'pkg/a.txt', typeflag: '0', data: 'ok' }]);
    await assert.rejects(
      () => extractTarStreamSafely(Readable.from([okTar]), path.join(tmpRoot, 'filter-escape'), {
        fileFilter: () => '../escape.txt',
      }),
      (e) => e instanceof ArchiveError && e.code === 'ARCHIVE_UNSAFE',
      'fileFilter 返回路径穿越必须被二次校验拦截',
    );
  });

  // ── 10. R1 F3: 路由大小写/编码归一、缺 Host、严格 MIME 与 body 错误兜底 ──────
  await test('F3: 受保护路由大小写/多斜杠/编码归一、严格 JSON MIME 与 body 错误前门禁复核', () => {
    assert.equal(isProtectedLocalOnlyRoute('POST', '/API//Cli-Installer/Install/'), true);
    assert.equal(isProtectedLocalOnlyRoute('HEAD', '/api/cli-installer/status'), true);
    assert.equal(isProtectedLocalOnlyRoute('POST', '/api/cli-installer/%ZZ'), true);
    assert.equal(isProtectedLocalOnlyRoute('GET', '/api/cli-installer/mirrors'), false);

    assert.equal(isStrictJsonContentType('application/json'), true);
    assert.equal(isStrictJsonContentType('application/json; charset=utf-8'), true);
    assert.equal(isStrictJsonContentType('text/plain; x=application/json'), false);
    assert.equal(isStrictJsonContentType(''), false);

    // 缺失/空 Host 返 403 FORBIDDEN_ORIGIN
    const noHostRes = checkLocalSameOriginHeaders({
      socket: { remoteAddress: '127.0.0.1' },
      headers: {},
    });
    assert.equal(noHostRes.ok, false);
    assert.equal(noHostRes.code, 'FORBIDDEN_ORIGIN');

    // cliInstallerBodyErrorHandler 兜底：非本机畸形 JSON 返 403 LOCAL_ONLY，非回环 Host 返 403 FORBIDDEN_ORIGIN
    const makeMockRes = () => {
      const out = { statusCode: 200, headers: {}, body: null };
      return {
        out,
        setHeader(k, v) { out.headers[k] = v; },
        status(code) { out.statusCode = code; return this; },
        json(b) { out.body = b; return this; },
      };
    };
    const syntaxErr = Object.assign(new SyntaxError('Unexpected token'), { status: 400, type: 'entity.parse.failed' });

    const r1 = makeMockRes();
    cliInstallerBodyErrorHandler(
      syntaxErr,
      { method: 'POST', originalUrl: '/API/cli-installer/install', socket: { remoteAddress: '192.168.1.50' }, headers: { host: '127.0.0.1:6771' } },
      r1,
      () => assert.fail('不应调用 next'),
    );
    assert.equal(r1.out.statusCode, 403);
    assert.equal(r1.out.body?.code, 'LOCAL_ONLY');

    const r2 = makeMockRes();
    cliInstallerBodyErrorHandler(
      syntaxErr,
      { method: 'POST', originalUrl: '/api/cli-installer/install', socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'evil.example.com:6771' } },
      r2,
      () => assert.fail('不应调用 next'),
    );
    assert.equal(r2.out.statusCode, 403);
    assert.equal(r2.out.body?.code, 'FORBIDDEN_ORIGIN');

    const r3 = makeMockRes();
    cliInstallerBodyErrorHandler(
      syntaxErr,
      { method: 'POST', originalUrl: '/api/cli-installer/install', socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:6771' } },
      r3,
      () => assert.fail('不应调用 next'),
    );
    assert.equal(r3.out.statusCode, 400);
    assert.equal(r3.out.body?.code, 'INVALID_INPUT');
  });

  // ── 11. R1 M1: Windows .cmd/.bat 使用 call 并通配清环境变量 ─────────────────
  await test('M1: Windows .cmd/.bat 登录脚本使用 call 返回控制权并通配清除环境变量', () => {
    const cmdScript = buildOfficialLoginScript('C:\\Users\\me\\claude.cmd', { platform: 'win32' });
    assert.ok(cmdScript.includes('call "C:\\Users\\me\\claude.cmd" auth login'), '.cmd 入口必须用 call 调用');
    assert.ok(cmdScript.includes('set ANTHROPIC_ 2^>nul'));
    assert.ok(cmdScript.includes('set CLAUDE_CODE_ 2^>nul'));
    assert.ok(cmdScript.includes('set CLAUDE_AGENT_ 2^>nul'));
    assert.ok(cmdScript.includes('set "CLAUDE_MODEL="'));
    assert.ok(cmdScript.includes('set "CLAUDECODE="'));
    assert.ok(cmdScript.includes('set "AI_AGENT="'));

    const exeScript = buildOfficialLoginScript('C:\\Users\\me\\claude.exe', { platform: 'win32' });
    assert.ok(exeScript.includes('"C:\\Users\\me\\claude.exe" auth login'));
    assert.equal(exeScript.includes('call "C:\\Users\\me\\claude.exe"'), false, '.exe 无需多加 call');
  });

  // ── 12. R1 M2: 并发 TOCTOU 二次复检与 SSE cancelling 重连防倒退 ────────────
  await test('M2: startInstall await 后复检外部更新互斥 + cancelInstall 后重连 SSE 不倒退 stage', async () => {
    _resetCliInstallerForTest();
    // 1) TOCTOU 复检：statfs 异步期间外部更新启动
    let externalRunning = false;
    setExternalUpdateRunningChecker(() => externalRunning);
    const toctouRes = await startInstall(
      { source: 'npmmirror' },
      {
        statfsImpl: async () => {
          externalRunning = true;
          return { bavail: 1024n * 1024n, bsize: 4096n };
        },
      },
    );
    assert.equal(toctouRes.ok, false);
    assert.equal(toctouRes.status, 409);
    assert.equal(toctouRes.code, 'UPDATE_IN_PROGRESS');
    setExternalUpdateRunningChecker(() => false);

    // 2) cancelInstall 后重连 SSE 仅发 cancelling stage，绝不重放早期 resolving/downloading 倒退状态
    let markFetchStarted = null;
    const fetchStarted = new Promise((r) => { markFetchStarted = r; });
    let releaseFetch = null;
    const fetchDone = new Promise((r) => { releaseFetch = r; });
    const startRes = await startInstall(
      { source: 'npmmirror', autoFallback: false },
      {
        statfsImpl: async () => ({ bavail: 1024n * 1024n, bsize: 4096n }),
        lookupImpl: async () => [{ address: '1.1.1.1', family: 4 }],
        fetchImpl: (_url, opts) => new Promise((_resolve, reject) => {
          markFetchStarted();
          const onAbort = () => {
            // 延后一小段时间再 reject，制造真实 cancelling 窗口
            setTimeout(() => {
              const e = new Error('aborted');
              e.name = 'AbortError';
              reject(e);
              releaseFetch();
            }, 80);
          };
          if (opts?.signal?.aborted) onAbort();
          else opts?.signal?.addEventListener('abort', onAbort, { once: true });
        }),
      },
    );
    assert.equal(startRes.ok, true);
    await fetchStarted;
    const cancelRes = cancelInstall(startRes.jobId);
    assert.equal(cancelRes.cancelled, true);

    const frames = [];
    const mockReq = { on() {} };
    const mockRes = {
      writableEnded: false,
      destroyed: false,
      writeHead() {},
      flushHeaders() {},
      write(chunk) { frames.push(String(chunk)); return true; },
      end() { this.writableEnded = true; },
      destroy() { this.destroyed = true; },
      on() {},
    };
    const sse = attachSseStream(mockReq, mockRes, startRes.jobId);
    assert.equal(sse.ok, true);
    const raw = frames.join('');
    assert.ok(raw.includes('"stage":"cancelling"'), '重连 SSE 必须保持 cancelling 状态');
    assert.equal(raw.includes('"stage":"resolving"'), false, '重连 SSE 不得重放早期 resolving 倒退 cancelling');
    assert.equal(raw.includes('"stage":"downloading"'), false, '重连 SSE 不得重放早期 downloading 倒退 cancelling');

    await fetchDone;
    await new Promise((r) => setTimeout(r, 40));
    _resetCliInstallerForTest();
  });

  // ── 13. R1 M4 & 建议 10/11: 代理规范化、扩展封禁网段、字段白名单与含 @ 密码脱敏 ─
  await test('M4 & 建议: normalizeProxyUrl、扩展 IP 封禁、请求体白名单与含 @ 密码/socks5 脱敏', async () => {
    assert.equal(normalizeProxyUrl('127.0.0.1:7897'), 'http://127.0.0.1:7897/');
    assert.equal(normalizeProxyUrl('https://proxy.local:8443'), 'https://proxy.local:8443/');
    assert.equal(normalizeProxyUrl('socks5://127.0.0.1:1080'), null);
    assert.equal(normalizeProxyUrl('file:///etc/passwd'), null);

    // socks5 代理不应被 buildCandidateSourceList 误判为可用 HTTP 代理而加入 npmjs 备选
    _resetCliInstallerForTest();
    setLiveProxyDetector(async () => 'socks5://127.0.0.1:1080');
    try {
      const candsWithSocks = await buildCandidateSourceList('auto', true);
      assert.equal(candsWithSocks.includes('npmjs'), false, 'socks5 代理不应自动纳入 npmjs 回退');
    } finally {
      setLiveProxyDetector(null);
    }

    for (const ip of ['192.0.0.1', '192.0.2.1', '192.88.99.1', '198.51.100.1', '203.0.113.1', '2002::1', '2001:0:4136::1', '100::1']) {
      assert.equal(isBlockedIp(ip), true, `应拦截保留/过渡网段 ${ip}`);
    }

    const unknownFieldRes = validateInstallRequestBody({ source: 'auto', unexpectedFlag: true });
    assert.equal(unknownFieldRes.ok, false);
    assert.equal(unknownFieldRes.code, 'INVALID_INPUT');

    const atSanitized = stripUrlCredentialsAndQuery('http://user:p@ss@127.0.0.1:7897/path?token=secret');
    assert.equal(atSanitized.includes('user'), false);
    assert.equal(atSanitized.includes('p@ss'), false);
    assert.equal(atSanitized.includes('secret'), false);
    assert.ok(atSanitized.includes('127.0.0.1:7897'));

    const socksErr = sanitizeErrorText('connect failed via socks5://alice:s@cret@127.0.0.1:1080/x?a=1');
    assert.equal(socksErr.includes('alice'), false);
    assert.equal(socksErr.includes('s@cret'), false);
    assert.equal(socksErr.includes('a=1'), false);
  });

  // ── 14. R4/R6: 取消窗口内滞后 onStage 真实触达并被 updateStage 拦截不倒退 ────
  await test('R4/R6: 取消瞬间滞后元数据 text() 放行后真实触达 onStage("downloading") 且被 updateStage 拦截不倒退', async () => {
    _resetCliInstallerForTest();
    let markTextBlocked = null;
    const textBlocked = new Promise((r) => { markTextBlocked = r; });
    let releaseTextGate = null;
    const textGate = new Promise((r) => { releaseTextGate = r; });
    let textReturned = false;
    let fetchCalls = 0;

    try {
      // 显式传 version 跳过 /latest 首跳；返回不含 body、仅实现 text() 的响应走 readResponseTextBounded 无流路径，
      // 在 text() 阻塞期间取消后再放行合法分包 JSON，使执行流真实触达 onStage('downloading') 后由 updateStage 拦截。
      const startRes = await startInstall(
        { source: 'npmmirror', version: '2.1.358', autoFallback: false },
        {
          statfsImpl: async () => ({ bavail: 1024n * 1024n, bsize: 4096n }),
          lookupImpl: async () => [{ address: '1.1.1.1', family: 4 }],
          fetchImpl: async () => {
            fetchCalls += 1;
            return {
              ok: true,
              status: 200,
              headers: new Headers(),
              async text() {
                markTextBlocked();
                await textGate;
                textReturned = true;
                return JSON.stringify({
                  version: '2.1.358',
                  dist: {
                    tarball: 'https://cdn.npmmirror.com/pkg.tgz',
                    integrity: 'sha512-AAAA==',
                  },
                });
              },
            };
          },
        },
      );
      assert.equal(startRes.ok, true);
      await textBlocked;

      // 挂接 SSE 并在 text() 阻塞窗口中发起取消
      const sseFrames = [];
      const mockReq = { on() {} };
      const mockRes = {
        writableEnded: false,
        destroyed: false,
        writeHead() {},
        flushHeaders() {},
        write(chunk) { sseFrames.push(String(chunk)); return true; },
        end() { this.writableEnded = true; },
        destroy() { this.destroyed = true; },
        on() {},
      };
      attachSseStream(mockReq, mockRes, startRes.jobId);
      const cancelRes = cancelInstall(startRes.jobId);
      assert.equal(cancelRes.cancelled, true);
      assert.equal(getCurrentJobSnapshot().stage, 'cancelling');

      // 放行滞后 text()，让执行流完整通过 parseJsonNoProto -> validateTargetUrl -> parseSriIntegrity -> onStage('downloading') -> streamDownloadAndHash(CANCELLED)
      releaseTextGate();
      for (let i = 0; i < 40; i += 1) {
        if (getCurrentJobSnapshot().status !== 'running') break;
        await new Promise((r) => setTimeout(r, 25));
      }

      assert.equal(fetchCalls, 1, '仅应发起 1 次平台分包元数据请求，取消后绝不真正发起 tarball 请求');
      assert.equal(textReturned, true, '滞后 text() 必须真实返回，确保执行流抵达 onStage("downloading")');
      assert.equal(getCurrentJobSnapshot().status, 'cancelled');
      const joined = sseFrames.join('');
      assert.ok(joined.includes('"stage":"cancelling"'), 'SSE 必须包含 cancelling 阶段帧');
      assert.equal(joined.includes('"stage":"downloading"'), false, 'cancelling 后滞后 onStage("downloading") 必须被 updateStage 拦截');
    } finally {
      releaseTextGate?.();
      _resetCliInstallerForTest();
    }
  });

  // ── 15. R4/R6: onboardingStore 双向漏广播兜底、fromWs 隔离与双序号守卫 ───────
  await test('R4/R6: onboardingStore 依据 data.managed.installed 双向补刷 + 一致态 fromWs 隔离 + 双 seq 守卫', async () => {
    const {
      DEFAULT_JOB,
      handleCliStatusChangedEvent,
      useOnboardingStore,
    } = await import('../../client/src/stores/onboardingStore.js');
    const { useUpdateStore, setUpdateStoreAdapters } = await import('../../client/src/stores/updateStore.js');

    const origGlobalFetch = globalThis.fetch;
    let statusPayload = { ok: true, managed: { installed: true }, job: DEFAULT_JOB };
    let mockInstalls = [{ managed: true, method: 'managed', active: true }];
    const updateCalls = [];
    const obCalls = [];

    // 拦截 updateStore 的 fetch 与全局 fetch（动态跟随 mockInstalls，防止跨步骤脏状态）
    setUpdateStoreAdapters({
      fetch: async (url) => {
        updateCalls.push(String(url));
        if (String(url).includes('/api/claude-installs')) {
          return new Response(JSON.stringify({ installs: mockInstalls }), { status: 200 });
        }
        return new Response(JSON.stringify({ installed: mockInstalls.length > 0, currentVersion: '2.1.358', method: 'managed' }), { status: 200 });
      },
    });
    globalThis.fetch = async (url) => {
      obCalls.push(String(url));
      if (String(url).includes('/api/cli-installer/status')) {
        return new Response(JSON.stringify(statusPayload), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, localInstallAllowed: true, shouldShow: false }), { status: 200 });
    };

    try {
      // 1) 首启尚未加载设置页（ccInstalls === null）时，不额外多发 updateStore 请求
      useUpdateStore.getState().resetForTests();
      useOnboardingStore.setState({ onboardingStatus: { localInstallAllowed: true }, job: DEFAULT_JOB });
      updateCalls.length = 0;
      statusPayload = { ok: true, managed: { installed: true }, job: DEFAULT_JOB };
      mockInstalls = [{ managed: true, method: 'managed', active: true }];
      await useOnboardingStore.getState().loadInstallerStatus();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(updateCalls.length, 0, 'ccInstalls === null 时不应额外触发 updateStore 请求');

      // 2) 设置页已加载且为空数组 []，后端 managed.installed === true（安装后漏广播）→ 触发补刷
      useUpdateStore.setState({ ccInstalls: [] });
      updateCalls.length = 0;
      await useOnboardingStore.getState().loadInstallerStatus();
      await new Promise((r) => setTimeout(r, 25));
      assert.ok(updateCalls.some((u) => u.includes('/api/claude-installs')), '安装后漏广播必须补刷 loadCcInstalls');
      assert.ok(updateCalls.some((u) => u.includes('/api/claude-version-check')), '安装后漏广播必须补刷 loadCcVersion');

      // 3) 一致态（ccInstalls 已含 managed 且 managed.installed === true）→ 不重复请求
      updateCalls.length = 0;
      await useOnboardingStore.getState().loadInstallerStatus();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(updateCalls.length, 0, 'managed 状态一致时不应重复刷新');

      // 4) 卸载后漏广播（ccInstalls 仍残留 managed，后端 managed.installed === false）→ 对称补刷并收敛为 []
      statusPayload = { ok: true, managed: { installed: false }, job: DEFAULT_JOB };
      mockInstalls = [];
      updateCalls.length = 0;
      await useOnboardingStore.getState().loadInstallerStatus();
      await new Promise((r) => setTimeout(r, 25));
      assert.ok(updateCalls.some((u) => u.includes('/api/claude-installs')), '卸载后漏广播必须对称补刷 loadCcInstalls');
      assert.ok(updateCalls.some((u) => u.includes('/api/claude-version-check')), '卸载后漏广播必须对称补刷 loadCcVersion');
      assert.deepEqual(useUpdateStore.getState().ccInstalls, [], '补刷后 ccInstalls 应与卸载态一致');

      // 5a) 回到完全一致态（ccInstalls === [] 且 statusPayload.managed.installed === false），
      //     本地自发 uninstalled 事件仅重置 job，等待异步链路落定后仍绝不二次回调 updateStore
      useOnboardingStore.setState({ job: { ...DEFAULT_JOB, jobId: 'j1', status: 'done', stage: 'done' } });
      updateCalls.length = 0;
      handleCliStatusChangedEvent({ action: 'uninstalled' });
      await new Promise((r) => setTimeout(r, 35));
      assert.equal(useOnboardingStore.getState().job.status, 'idle', '卸载事件应重置陈旧 done job');
      assert.equal(updateCalls.length, 0, '一致态下非 fromWs 本地事件不得二次回调 updateStore');

      // 5b) 一致态下（不会触发漏广播兜底），验证 fromWs:true 独立驱动 updateStore 联动刷新
      updateCalls.length = 0;
      handleCliStatusChangedEvent({ action: 'installed', fromWs: true });
      await new Promise((r) => setTimeout(r, 35));
      assert.ok(updateCalls.some((u) => u.includes('/api/claude-installs')), 'fromWs:true 安装广播必须独立刷新 ccInstalls');
      assert.ok(updateCalls.some((u) => u.includes('/api/claude-version-check')), 'fromWs:true 安装广播必须独立刷新 ccInfo');

      // 6) loadCcVersion 与 loadCcInstalls 并发序号守卫：后发先至不被先发后至的旧响应覆盖
      let resolveSlowVer = null;
      const slowVerResp = new Promise((r) => { resolveSlowVer = r; });
      let resolveSlowInst = null;
      const slowInstResp = new Promise((r) => { resolveSlowInst = r; });
      let verCall = 0;
      let instCall = 0;
      setUpdateStoreAdapters({
        fetch: async (url) => {
          if (String(url).includes('/api/claude-installs')) {
            instCall += 1;
            if (instCall === 1) {
              await slowInstResp;
              return new Response(JSON.stringify({ installs: [] }), { status: 200 });
            }
            return new Response(JSON.stringify({ installs: [{ managed: true, method: 'managed', version: '2.1.999' }] }), { status: 200 });
          }
          verCall += 1;
          if (verCall === 1) {
            await slowVerResp;
            return new Response(JSON.stringify({ installed: false, currentVersion: null }), { status: 200 });
          }
          return new Response(JSON.stringify({ installed: true, currentVersion: '2.1.999', method: 'managed' }), { status: 200 });
        },
      });
      const pv1 = useUpdateStore.getState().loadCcVersion();
      const pv2 = useUpdateStore.getState().loadCcVersion();
      await pv2;
      assert.equal(useUpdateStore.getState().ccInfo?.currentVersion, '2.1.999');
      resolveSlowVer();
      await pv1;
      assert.equal(useUpdateStore.getState().ccInfo?.currentVersion, '2.1.999', '旧 loadCcVersion 响应不得覆盖新结果');

      const pi1 = useUpdateStore.getState().loadCcInstalls();
      const pi2 = useUpdateStore.getState().loadCcInstalls();
      await pi2;
      assert.equal(useUpdateStore.getState().ccInstalls?.length, 1);
      resolveSlowInst();
      await pi1;
      assert.equal(useUpdateStore.getState().ccInstalls?.length, 1, '旧 loadCcInstalls 响应不得覆盖新列表');
    } finally {
      globalThis.fetch = origGlobalFetch;
      setUpdateStoreAdapters();
      useUpdateStore.getState().resetForTests();
      useOnboardingStore.setState({
        onboardingStatus: null,
        installerStatus: null,
        job: DEFAULT_JOB,
        fallbackNotice: null,
      });
    }
  });

  // ── 16. R5/R6: 仅 HTTP 404/405/501 回退包根；超时/断连/503/504 严禁回退 ──────
  await test('R5/R6: 超时/断连/HTTP 503/504 不发起包根二次请求，HTTP 404 仍正常回退包根元数据', async () => {
    const { InstallerError } = await import('../../server/services/cli-installer.js');
    _resetCliInstallerForTest();
    setLiveProxyDetector(async () => null);
    const runOneNoFallback = async (fetchImpl) => {
      _resetCliInstallerForTest();
      const urls = [];
      const res = await startInstall(
        { source: 'npmmirror', autoFallback: false },
        {
          statfsImpl: async () => ({ bavail: 1024n * 1024n, bsize: 4096n }),
          lookupImpl: async () => [{ address: '1.1.1.1', family: 4 }],
          fetchImpl: async (url, opts) => {
            urls.push(String(url));
            return fetchImpl(url, opts);
          },
        },
      );
      assert.equal(res.ok, true);
      for (let i = 0; i < 40; i += 1) {
        if (getCurrentJobSnapshot().status !== 'running') break;
        await new Promise((r) => setTimeout(r, 20));
      }
      return { urls, snap: getCurrentJobSnapshot() };
    };

    try {
      // 1) /latest 抛出 NETWORK_TIMEOUT (networkLayer: true) → 总请求数 === 1
      const c1 = await runOneNoFallback(async () => {
        throw new InstallerError('NETWORK_TIMEOUT', 'simulated blackhole timeout', { networkLayer: true });
      });
      assert.equal(c1.snap.status, 'error');
      assert.equal(c1.snap.errorCode, 'NETWORK_TIMEOUT');
      assert.equal(c1.urls.length, 1, `网络超时不应回退包根，实际: ${c1.urls.join(', ')}`);

      // 2) /latest 抛出普通网络断连（SOURCE_UNREACHABLE + networkLayer: true）→ 总请求数 === 1
      const c2 = await runOneNoFallback(async () => {
        throw new InstallerError('SOURCE_UNREACHABLE', 'ECONNRESET', { networkLayer: true });
      });
      assert.equal(c2.snap.status, 'error');
      assert.equal(c2.urls.length, 1, `网络断连不应回退包根，实际: ${c2.urls.join(', ')}`);

      // 3) /latest 返回 HTTP 503 与 504 → 均不回退包根（总请求数 === 1）
      for (const code of [503, 504]) {
        const cHttp = await runOneNoFallback(async () => new Response('Unavailable', { status: code }));
        assert.equal(cHttp.snap.status, 'error');
        assert.equal(cHttp.urls.length, 1, `HTTP ${code} 不应回退包根，实际: ${cHttp.urls.join(', ')}`);
      }

      // 4) /latest 与平台 /2.1.358 返回 HTTP 404 → 均正常回退包根元数据继续解析
      const c404 = await runOneNoFallback(async (url) => {
        const u = String(url);
        if (u.endsWith('/latest')) {
          return new Response('Not Found', { status: 404 });
        }
        if (u.endsWith('/@anthropic-ai%2Fclaude-code')) {
          return new Response(JSON.stringify({ 'dist-tags': { latest: '2.1.358' } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (u.endsWith('/2.1.358')) {
          return new Response('Not Found', { status: 404 });
        }
        if (u.includes('claude-code-') && !u.endsWith('.tgz')) {
          return new Response(JSON.stringify({
            versions: {
              '2.1.358': {
                dist: {
                  tarball: 'https://cdn.npmmirror.com/fake-2.1.358.tgz',
                  integrity: 'sha512-AAAA==',
                },
              },
            },
          }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response('Stop at tarball', { status: 500 });
      });
      assert.equal(c404.urls.length, 5, `HTTP 404 应回退两次包根并走到 tarball，实际: ${c404.urls.join(', ')}`);
      assert.ok(c404.urls[0].endsWith('/latest'));
      assert.ok(c404.urls[1].endsWith('/@anthropic-ai%2Fclaude-code'));
      assert.ok(c404.urls[2].endsWith('/2.1.358'));
      assert.ok(c404.urls[4].endsWith('/fake-2.1.358.tgz'));
    } finally {
      setLiveProxyDetector(null);
      _resetCliInstallerForTest();
    }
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
