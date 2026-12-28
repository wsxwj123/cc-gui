// r331b 纯 Node 零依赖 ZIP32 安全夹具构造器（覆盖 T09 / 接口 §3.1 全部归档安全边界）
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
 * 构造标准 ZIP32 归档并支持精准注入安全边界形态：
 * entries: [{
 *   name, content, compress?, method?, dataDescriptor?, encrypted?,
 *   unixMode?, corruptCrc?, overrideLocalName?, overrideLocalUncompSize?,
 *   overrideCdUncompSize?, level?
 * }]
 */
export function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const item of entries) {
    const rawBuf = Buffer.isBuffer(item.content)
      ? item.content
      : Buffer.from(String(item.content ?? ''), 'utf8');
    const useDeflate = item.compress !== false;
    const compBuf = useDeflate ? zlib.deflateRawSync(rawBuf, { level: item.level ?? 6 }) : rawBuf;
    const method = item.method !== undefined ? item.method : (useDeflate ? 8 : 0);

    let flags = 0x0800; // UTF-8
    if (item.dataDescriptor) flags |= 0x0008; // bit 3: delayed length/CRC in data descriptor
    if (item.encrypted) flags |= 0x0001; // bit 0: encrypted

    const realCrc = crc32(rawBuf);
    const crc = item.corruptCrc ? ((realCrc ^ 0x5a5a5a5a) >>> 0) : realCrc;
    const compSize = compBuf.length;
    const uncompSize = rawBuf.length;

    const lfhCrc = item.dataDescriptor ? 0 : crc;
    const lfhCompSize = item.dataDescriptor ? 0 : compSize;
    const lfhUncompSize = item.dataDescriptor
      ? 0
      : (item.overrideLocalUncompSize !== undefined ? item.overrideLocalUncompSize : uncompSize);
    const cdUncompSize = item.overrideCdUncompSize !== undefined ? item.overrideCdUncompSize : uncompSize;

    const cdNameBuf = Buffer.from(item.name, 'utf8');
    const localNameBuf = Buffer.from(item.overrideLocalName ?? item.name, 'utf8');
    const unixMode = item.unixMode !== undefined ? item.unixMode : 0o100755;
    const extAttrs = (unixMode << 16) >>> 0;

    // Local File Header (30 bytes)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0x5421, 12);
    lfh.writeUInt32LE(lfhCrc, 14);
    lfh.writeUInt32LE(lfhCompSize, 18);
    lfh.writeUInt32LE(lfhUncompSize, 22);
    lfh.writeUInt16LE(localNameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localParts.push(lfh, localNameBuf, compBuf);
    let entryLocalLen = lfh.length + localNameBuf.length + compBuf.length;

    if (item.dataDescriptor) {
      const dd = Buffer.alloc(16);
      dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(crc, 4);
      dd.writeUInt32LE(compSize, 8);
      dd.writeUInt32LE(uncompSize, 12);
      localParts.push(dd);
      entryLocalLen += dd.length;
    }

    // Central Directory File Header (46 bytes)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE((3 << 8) | 20, 4); // Unix
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(flags, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0x5421, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(compSize, 20);
    cdh.writeUInt32LE(cdUncompSize, 24);
    cdh.writeUInt16LE(cdNameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(extAttrs, 38);
    cdh.writeUInt32LE(offset, 42);

    centralParts.push(cdh, cdNameBuf);
    offset += entryLocalLen;
  }

  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

/** 构造 §3.1 / T11 全部 7 类代表性 ZIP 安全夹具 */
export function buildR331bZipVectors() {
  // 1) 合法延迟长度条目（Data Descriptor bit 3）+ 合法内部相对软链 + 高危 SUID 位（解包须剥除高危位）
  const validDelayedAndSymlink = buildZip([
    {
      name: 'chrome-mac-arm64/README.txt',
      content: 'r331b valid data-descriptor entry\n',
      dataDescriptor: true,
      unixMode: 0o104755, // SUID 应被剥离
    },
    {
      name: 'chrome-mac-arm64/link-readme',
      content: 'README.txt',
      compress: false,
      unixMode: 0o120777, // POSIX 相对内部软链
    },
  ]);

  // 2) CRC32 校验和篡改
  const corruptCrc = buildZip([
    { name: 'chrome/bin.txt', content: 'tampered payload', corruptCrc: true },
  ]);

  // 3) 加密条目 / 非法压缩方法
  const encryptedEntry = buildZip([
    { name: 'chrome/secret.txt', content: 'encrypted', encrypted: true },
  ]);

  // 4) Windows 保留设备名 / 盘符 / 尾点空格
  const windowsReserved = buildZip([
    { name: 'chrome/CON', content: 'x' },
    { name: 'chrome/C:evil.txt', content: 'x' },
    { name: 'chrome/trailing-dot.', content: 'x' },
  ]);

  // 5) 路径穿越 ../ 与越界/循环软链
  const traversalAndBadSymlink = buildZip([
    { name: '../r331b-zip-escape-sentinel.txt', content: 'MUST_NOT_ESCAPE' },
    { name: 'chrome/escape-link', content: '../../../etc/passwd', compress: false, unixMode: 0o120777 },
    { name: 'chrome/loop-a', content: 'loop-b', compress: false, unixMode: 0o120777 },
    { name: 'chrome/loop-b', content: 'loop-a', compress: false, unixMode: 0o120777 },
  ]);

  // 6) Unicode NFC vs NFD 规范化文件名碰撞
  const unicodeCollision = buildZip([
    { name: 'chrome/caf\u00e9.txt', content: 'nfc' },
    { name: 'chrome/cafe\u0301.txt', content: 'nfd' },
  ]);

  // 7) 压缩比 > 20:1 炸弹（4 MiB 全零压缩后仅约 4 KiB，压缩比 ~1000:1）
  const zipBomb = buildZip([
    { name: 'chrome/bomb.bin', content: Buffer.alloc(4 * 1024 * 1024, 0x00), level: 9 },
  ]);

  return {
    validDelayedAndSymlink,
    corruptCrc,
    encryptedEntry,
    windowsReserved,
    traversalAndBadSymlink,
    unicodeCollision,
    zipBomb,
  };
}
