// r327 纯 Node tar.gz / PAX / GNU LongName 夹具构造器 + 本机真实 Mach-O 桩二进制编译器
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';

export function sha512Integrity(buf) {
  return `sha512-${crypto.createHash('sha512').update(buf).digest('base64')}`;
}

export function sha1Hex(buf) {
  return crypto.createHash('sha1').update(buf).digest('hex');
}

export function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** 构造单个 512 字节 POSIX ustar 头 */
export function buildUstarHeader({ name, mode = 0o755, size = 0, typeflag = '0', linkname = '' }) {
  const buf = Buffer.alloc(512, 0);
  const nameBuf = Buffer.from(name, 'utf8');
  if (nameBuf.length > 100) {
    throw new Error(`ustar name 超过 100 字节，请使用 PAX/GNU LongName: ${name}`);
  }
  nameBuf.copy(buf, 0);
  buf.write(mode.toString(8).padStart(7, '0') + '\0', 100, 'ascii');
  buf.write('0000000\0', 108, 'ascii');
  buf.write('0000000\0', 116, 'ascii');
  buf.write(size.toString(8).padStart(11, '0') + '\0', 124, 'ascii');
  buf.write('00000000000\0', 136, 'ascii');
  buf.fill(0x20, 148, 156);
  buf.write(typeflag, 156, 'ascii');
  if (linkname) {
    const linkBuf = Buffer.from(linkname, 'utf8');
    if (linkBuf.length > 100) throw new Error(`ustar linkname 超过 100 字节: ${linkname}`);
    linkBuf.copy(buf, 157);
  }
  buf.write('ustar\0', 257, 'ascii');
  buf.write('00', 263, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += buf[i];
  buf.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
  return buf;
}

function pad512(buf) {
  const rem = buf.length % 512;
  return rem === 0 ? Buffer.alloc(0) : Buffer.alloc(512 - rem, 0);
}

/** 编码 PAX key=value 记录 */
export function buildPaxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body, 'utf8') + 2;
  while (true) {
    const line = `${len}${body}`;
    const actual = Buffer.byteLength(line, 'utf8');
    if (actual === len) return Buffer.from(line, 'utf8');
    len = actual;
  }
}

/**
 * 构建 tar.gz 归档字节流。
 * entries: [{ name, content?, mode?, typeflag?, linkname?, rawHeaderName? }]
 */
export function buildTarGz(entries, { gzipLevel = 1 } = {}) {
  const chunks = [];
  for (const e of entries) {
    const typeflag = e.typeflag || '0';
    const data = e.content !== undefined ? (Buffer.isBuffer(e.content) ? e.content : Buffer.from(e.content)) : Buffer.alloc(0);
    const mode = e.mode ?? (typeflag === '5' ? 0o755 : typeflag === '2' ? 0o777 : 0o755);
    chunks.push(buildUstarHeader({
      name: e.rawHeaderName ?? e.name,
      mode,
      size: data.length,
      typeflag,
      linkname: e.linkname || '',
    }));
    if (data.length > 0) {
      chunks.push(data);
      chunks.push(pad512(data));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(chunks), { level: gzipLevel });
}

const compiledStubCache = new Map();

/**
 * 在临时目录编译真实本机可执行桩二进制（macOS arm64/x64 产生真实 Mach-O 魔数，
 * 可通过魔数校验与隔离环境 --version 自检）。
 */
export function getStubClaudeBinary(binDir, version = '2.1.358', { mode = 'ok', minBytes = 0 } = {}) {
  const key = `${binDir}:${version}:${mode}:${minBytes}`;
  if (compiledStubCache.has(key)) return compiledStubCache.get(key);

  fs.mkdirSync(binDir, { recursive: true });
  const srcPath = path.join(binDir, `stub-${version.replace(/[^a-z0-9]/gi, '_')}-${mode}-${minBytes}.c`);
  const outPath = path.join(binDir, `stub-${version.replace(/[^a-z0-9]/gi, '_')}-${mode}-${minBytes}`);

  const body = mode === 'fail-exit'
    ? 'return 1;'
    : mode === 'bad-version'
      ? 'puts("not-a-semver-output"); return 0;'
      : mode === 'hang'
        ? 'sleep(60); return 0;'
        : `if (argc > 1 && strcmp(argv[1], "--version") == 0) { puts("${version} (Claude Code)"); return 0; } puts("${version} (Claude Code)"); return 0;`;

  const padDecl = minBytes > 0 ? `static const char pad[${minBytes}] = {1};` : '';
  const padUse = minBytes > 0 ? 'if (argc == 999) return pad[0];' : '';
  const cSource = [
    '#include <stdio.h>',
    '#include <string.h>',
    '#include <unistd.h>',
    padDecl,
    'int main(int argc, char **argv) {',
    padUse,
    body,
    '}',
    '',
  ].join('\n');

  fs.writeFileSync(srcPath, cSource, 'utf8');
  execFileSync('cc', ['-O0', srcPath, '-o', outPath], { stdio: 'ignore' });
  const buf = fs.readFileSync(outPath);
  compiledStubCache.set(key, buf);
  return buf;
}

/** 构造异架构假二进制（Mach-O arm64 宿主下返回 ELF x86_64 魔数；其他宿主返回相反架构） */
export function buildWrongArchBinary() {
  const buf = Buffer.alloc(65536, 0);
  if (process.platform === 'darwin' && process.arch === 'arm64') {
    // Mach-O 64-bit little endian + CPU_TYPE_X86_64 (0x01000007)
    buf.writeUInt32LE(0xfeedfacf, 0);
    buf.writeUInt32LE(0x01000007, 4);
  } else {
    // ELF 64-bit x86_64
    buf.set([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00], 0);
    buf.writeUInt16LE(0x3e, 18);
  }
  return buf;
}

/** 构造合法 npm 托管安装 tarball（含 package/package.json 与 package/claude 真实二进制） */
export function buildValidNpmTarball(binDir, {
  version = '2.1.358',
  pkgName = '@anthropic-ai/claude-code',
  binaryMode = 'ok',
  binaryBuf = null,
  extraEntries = [],
  includePaxAndGnu = false,
  padBinaryBytes = 0,
  gzipLevel = 1,
} = {}) {
  const bin = binaryBuf || getStubClaudeBinary(binDir, version, { mode: binaryMode, minBytes: padBinaryBytes });
  const pkgJson = JSON.stringify({
    name: pkgName,
    version,
    bin: { claude: 'claude' },
  }, null, 2);

  const entries = [];
  if (includePaxAndGnu) {
    // 全局 PAX 头 (g)
    const gData = buildPaxRecord('comment', 'r327-global-pax-fixture');
    entries.push({ name: 'pax_global_header', typeflag: 'g', content: gData, mode: 0o644 });
    // 单条目 PAX 头 (x)
    const xPath = 'package/docs/pax-extended-note.txt';
    const xData = buildPaxRecord('path', xPath);
    entries.push({ name: 'PaxHeaders/note', typeflag: 'x', content: xData, mode: 0o644 });
    entries.push({ name: 'package/docs/placeholder.txt', typeflag: '0', content: Buffer.from('ok\n'), mode: 0o644 });
    // GNU 长文件名扩展头 (L)
    const longPath = `package/docs/${'long-segment-'.repeat(10)}readme.txt\0`;
    entries.push({ name: '././@LongLink', typeflag: 'L', content: Buffer.from(longPath, 'utf8'), mode: 0o644 });
    entries.push({ name: 'package/docs/truncated', typeflag: '0', content: Buffer.from('gnu-long-ok\n'), mode: 0o644 });
  }

  entries.push(
    { name: 'package/', typeflag: '5', mode: 0o755 },
    { name: 'package/package.json', typeflag: '0', content: Buffer.from(pkgJson, 'utf8'), mode: 0o644 },
    { name: 'package/claude', typeflag: '0', content: bin, mode: 0o755 },
    ...extraEntries,
  );

  return buildTarGz(entries, { gzipLevel });
}

/** 构造各种恶意 tar.gz 场景 */
export function buildMaliciousTarball(kind, binDir, version = '2.1.358') {
  const pkgJson = Buffer.from(JSON.stringify({ name: '@anthropic-ai/claude-code', version, bin: { claude: 'claude' } }));
  const bin = getStubClaudeBinary(binDir, version);
  const base = [
    { name: 'package/package.json', typeflag: '0', content: pkgJson, mode: 0o644 },
    { name: 'package/claude', typeflag: '0', content: bin, mode: 0o755 },
  ];

  switch (kind) {
    case 'traversal':
      return buildTarGz([...base, { name: '../r327-escape.txt', typeflag: '0', content: Buffer.from('pwn') }]);
    case 'absolute':
      return buildTarGz([...base, { name: '/tmp/r327-abs-escape.txt', typeflag: '0', content: Buffer.from('pwn') }]);
    case 'symlink':
      return buildTarGz([...base, { name: 'package/evil-link', typeflag: '2', linkname: '/etc/passwd' }]);
    case 'hardlink':
      return buildTarGz([...base, { name: 'package/evil-hard', typeflag: '1', linkname: 'package/claude' }]);
    case 'chardev':
      return buildTarGz([...base, { name: 'package/dev-char', typeflag: '3', mode: 0o600 }]);
    case 'fifo':
      return buildTarGz([...base, { name: 'package/pipe', typeflag: '6', mode: 0o600 }]);
    case 'unknown-type':
      return buildTarGz([...base, { name: 'package/weird', typeflag: 'Z', content: Buffer.from('x') }]);
    case 'oversized-pax':
      return buildTarGz([
        { name: 'PaxHeaders/big', typeflag: 'x', content: buildPaxRecord('comment', 'a'.repeat(70 * 1024)), mode: 0o644 },
        ...base,
      ]);
    case 'oversized-longname':
      return buildTarGz([
        { name: '././@LongLink', typeflag: 'L', content: Buffer.from(`package/${'a'.repeat(5000)}.txt\0`), mode: 0o644 },
        { name: 'package/trunc', typeflag: '0', content: Buffer.from('x') },
        ...base,
      ]);
    case 'reserved-name':
      return buildTarGz([...base, { name: 'package/CON.txt', typeflag: '0', content: Buffer.from('win') }]);
    case 'ads':
      return buildTarGz([...base, { name: 'package/file.txt:stream', typeflag: '0', content: Buffer.from('ads') }]);
    case 'case-collision':
      return buildTarGz([
        ...base,
        { name: 'package/Bin/tool', typeflag: '0', content: Buffer.from('a') },
        { name: 'package/bin/tool', typeflag: '0', content: Buffer.from('b') },
      ]);
    case 'too-many-entries': {
      const many = [...base];
      for (let i = 0; i < 66; i += 1) {
        many.push({ name: `package/f${i}.txt`, typeflag: '0', content: Buffer.from('x'), mode: 0o644 });
      }
      return buildTarGz(many);
    }
    default:
      throw new Error(`未知恶意归档类型: ${kind}`);
  }
}
