// r332 纯 Node 零依赖 ZIP 构造器与二进制/编码夹具（用于测试安全解包与 5 维体检引擎）
import zlib from 'node:zlib';

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let c = i;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[i] = c >>> 0;
}

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * 构造标准 ZIP32 归档，并支持按需注入恶意/畸形字段。
 * entries: [{ name, content, compress?, flags?, unixMode?, corruptCrc?, overrideLocalName?, overrideUncompressedSize? }]
 * opts: { multiDisk?: boolean }
 */
export function buildZip(entries, opts = {}) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const item of entries) {
    const rawBuf = Buffer.isBuffer(item.content)
      ? item.content
      : Buffer.from(String(item.content ?? ''), 'utf8');
    const useDeflate = item.compress !== false;
    const compBuf = useDeflate ? zlib.deflateRawSync(rawBuf, { level: item.level ?? 6 }) : rawBuf;
    const method = useDeflate ? 8 : 0;
    const flags = item.flags !== undefined ? item.flags : 0x0800; // UTF-8
    const realCrc = crc32(rawBuf);
    const crc = item.corruptCrc ? ((realCrc ^ 0xa5a5a5a5) >>> 0) : realCrc;
    const uncompSize = item.overrideUncompressedSize !== undefined ? item.overrideUncompressedSize : rawBuf.length;
    const compSize = compBuf.length;

    const cdNameBuf = Buffer.from(item.name, 'utf8');
    const localNameBuf = Buffer.from(item.overrideLocalName ?? item.name, 'utf8');
    const unixMode = item.unixMode !== undefined ? item.unixMode : 0o100644;
    const extAttrs = (unixMode << 16) >>> 0;

    // Local File Header (30 bytes + name)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4); // version needed
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10); // mod time
    lfh.writeUInt16LE(0x5421, 12); // mod date
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compSize, 18);
    lfh.writeUInt32LE(uncompSize, 22);
    lfh.writeUInt16LE(localNameBuf.length, 26);
    lfh.writeUInt16LE(0, 28); // extra len

    localParts.push(lfh, localNameBuf, compBuf);

    // Central Directory File Header (46 bytes + name)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE((3 << 8) | 20, 4); // Unix + v2.0
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(flags, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0x5421, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(compSize, 20);
    cdh.writeUInt32LE(uncompSize, 24);
    cdh.writeUInt16LE(cdNameBuf.length, 28);
    cdh.writeUInt16LE(0, 30); // extra len
    cdh.writeUInt16LE(0, 32); // comment len
    cdh.writeUInt16LE(0, 34); // disk start
    cdh.writeUInt16LE(0, 36); // internal attrs
    cdh.writeUInt32LE(extAttrs, 38); // external attrs (Unix mode)
    cdh.writeUInt32LE(offset, 42); // relative offset

    centralParts.push(cdh, cdNameBuf);
    offset += lfh.length + localNameBuf.length + compBuf.length;
  }

  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(opts.multiDisk ? 1 : 0, 4); // disk number
  eocd.writeUInt16LE(opts.multiDisk ? 2 : 0, 6); // cd start disk
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

export function makeSkillMd({ name = 'demo-skill', description = '测试技能说明', version = '1.0.0', body = '# 使用说明\n\n正常文本说明。' } = {}) {
  return `---\nname: ${name}\ndescription: ${description}\nversion: ${version}\n---\n\n${body}\n`;
}

// ---- 6 类原生可执行二进制魔数样本 ----
export const ELF_BINARY = Buffer.concat([
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]),
  Buffer.alloc(56, 0x00),
]);

export const PE_BINARY = (() => {
  const b = Buffer.alloc(128, 0x00);
  b.write('MZ', 0, 'ascii');
  b.writeUInt32LE(0x40, 0x3c); // e_lfanew -> 0x40
  b.write('PE\x00\x00', 0x40, 'ascii');
  b.writeUInt16LE(0x8664, 0x44); // AMD64 machine
  return b;
})();

export const MACHO_BINARY = Buffer.concat([
  Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01]),
  Buffer.alloc(56, 0x00),
]);

export const FAT_MACHO64_BINARY = Buffer.concat([
  Buffer.from([0xca, 0xfe, 0xba, 0xbf, 0x00, 0x00, 0x00, 0x01]),
  Buffer.alloc(56, 0x00),
]);

export const WASM_BINARY = Buffer.from([
  0x00, 0x61, 0x73, 0x6d, // \0asm
  0x01, 0x00, 0x00, 0x00, // version 1
]);

export const LNK_BINARY = Buffer.concat([
  Buffer.from([
    0x4c, 0x00, 0x00, 0x00, // HeaderSize 0x4c
    0x01, 0x14, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00,
    0xc0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46, // CLSID_ShellLink
  ]),
  Buffer.alloc(64, 0x00),
]);

// 合法 1x1 透明 PNG（魔数完整 + IHDR + IDAT + IEND）
export const VALID_PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489'
  + '0000000d49444154789c6360000000020001e221bc330000000049454e44ae426082',
  'hex',
);

export function encodeUtf16LE(text) {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
}

export function encodeUtf32LE(text) {
  const cps = Array.from(text, (ch) => ch.codePointAt(0));
  const out = Buffer.alloc(4 + cps.length * 4);
  // UTF-32LE BOM: FF FE 00 00
  out[0] = 0xff;
  out[1] = 0xfe;
  out[2] = 0x00;
  out[3] = 0x00;
  for (let i = 0; i < cps.length; i += 1) {
    out.writeUInt32LE(cps[i], 4 + i * 4);
  }
  return out;
}
