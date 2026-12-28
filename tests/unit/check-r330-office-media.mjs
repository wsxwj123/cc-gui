#!/usr/bin/env node
// r330 白盒单元测试：覆盖 Byte-Range/If-Range/安全打开、OOXML ZIP/ZIP64/OLE2/压缩比/位图头、
// 流式 XML SAX/编码/XXE/防原型污染、DOCX/XLSX 核心解析与日期/数字/合并格、敏感路径与前端纯函数。
// 运行：node tests/unit/check-r330-office-media.mjs
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

import {
  buildFileValidators,
  matchesIfRange,
  openRegularFileHandle,
  parseByteRange,
} from '../../server/utils/byte-range.js';
import {
  MAX_OFFICE_PROBE_TOTAL_BYTES,
  OfficeAbortedError,
  OfficeError,
  clearOfficeCdCache,
  crc32Buf,
  inspectImageHeader,
  isImageWithinLimits,
  isSafeZipEntryName,
  openSafeOoxmlArchive,
} from '../../server/utils/ooxml-zip.js';
import {
  MAX_XML_ATTR_LEN,
  MAX_XML_TEXT_LEN,
  createXmlSaxParser,
  decodeXmlEntities,
  parseContentTypes,
  resolveOoxmlRelTarget,
  sanitizeHttpHref,
} from '../../server/utils/ooxml-xml.js';
import { MAX_DOCX_UNIQUE_IMAGE_PROBES, parseDocxArchive } from '../../server/utils/docx-parse.js';
import {
  formatExcelDateSerial,
  formatExcelNumber,
  parseCellRef,
  parseColLetters,
  parseMergeRef,
  parseXlsxArchive,
} from '../../server/utils/xlsx-parse.js';
import { ensureHomeRealCached, isProtectedArtifactPath } from '../../server/services/session-artifacts.js';
import {
  PROTECTED_WRITE_RELPATHS,
  ensureFilesHomeRealCached,
  isProtectedCoreHomeFile,
  isStrictAbsoluteOfficePath,
} from '../../server/routes/files.js';
import {
  colIndexToLabel,
  extractDocxPlainText,
  formatSheetPageToCsv,
  mediaErrorHint,
  officeMediaKind,
  safeDocxHref,
} from '../../client/src/utils/officeMedia.js';
import { copyButtonKind } from '../../client/src/utils/fileCopy.js';

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r330-unit-')));
let passed = 0;
let failed = 0;

async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  ✗ ${name}\n      ${String(err?.stack || err).split('\n').slice(0, 5).join('\n      ')}`);
  }
}

function makeRawZip(entries, opts = {}) {
  const locals = [];
  const cds = [];
  let off = 0;
  for (const e of entries) {
    const nameBuf = Buffer.isBuffer(e.name) ? e.name : Buffer.from(e.name, 'utf8');
    const lNameBuf = e.localName ? Buffer.from(e.localName, 'utf8') : nameBuf;
    const raw = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data || '', 'utf8');
    const method = e.method ?? 8;
    const flags = e.flags ?? 0x0800;
    const comp = method === 8 ? zlib.deflateRawSync(raw) : raw;
    const crc = e.crc ?? crc32Buf(raw);
    const lfhCrc = e.lfhCrc !== undefined ? e.lfhCrc : crc;
    const lfhComp = e.lfhComp !== undefined ? e.lfhComp : comp.length;
    const lfhUncomp = e.lfhUncomp !== undefined ? e.lfhUncomp : raw.length;
    const cdUncomp = e.cdUncomp !== undefined ? e.cdUncomp : raw.length;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(e.lfhFlags ?? flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(lfhCrc >>> 0, 14);
    lfh.writeUInt32LE(lfhComp >>> 0, 18);
    lfh.writeUInt32LE(lfhUncomp >>> 0, 22);
    lfh.writeUInt16LE(lNameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    const start = off;
    locals.push(lfh, lNameBuf, comp);
    off += lfh.length + lNameBuf.length + comp.length;

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(e.versionMadeBy ?? 0x0314, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc >>> 0, 16);
    cd.writeUInt32LE(comp.length >>> 0, 20);
    cd.writeUInt32LE(cdUncomp >>> 0, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt32LE((e.extAttr ?? 0) >>> 0, 38);
    cd.writeUInt32LE((e.offsetOverride ?? start) >>> 0, 42);
    cds.push(cd, nameBuf);
  }
  const cdBuf = Buffer.concat(cds);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(opts.disk ?? 0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(off, 16);
  eocd.writeUInt16LE(0, 20);
  const parts = [...locals, cdBuf, eocd];
  if (opts.trailingGarbage) parts.push(Buffer.from(opts.trailingGarbage));
  return Buffer.concat(parts);
}

try {
  console.log('r330 白盒单元测试（Office 离线解析 + Byte-Range + XML/ZIP 安全 + 前端工具）');

  // ── 1. Byte-Range / If-Range / 防 TOCTOU 打开 ─────────────────────────────
  await check('Byte-Range 解析全分支（合法/夹紧/后缀/416/多区间与畸形回退）', () => {
    assert.deepEqual(parseByteRange(undefined, 100), { kind: 'none' });
    assert.deepEqual(parseByteRange('bytes=0-9', 100), { kind: 'partial', start: 0, end: 9, length: 10 });
    assert.deepEqual(parseByteRange('BYTES=90-500', 100), { kind: 'partial', start: 90, end: 99, length: 10 });
    assert.deepEqual(parseByteRange('bytes=95-', 100), { kind: 'partial', start: 95, end: 99, length: 5 });
    assert.deepEqual(parseByteRange('bytes=-10', 100), { kind: 'partial', start: 90, end: 99, length: 10 });
    assert.deepEqual(parseByteRange('bytes=-500', 100), { kind: 'partial', start: 0, end: 99, length: 100 });
    assert.deepEqual(parseByteRange('bytes=0-0', 0), { kind: 'unsatisfiable' });
    assert.deepEqual(parseByteRange('bytes=100-110', 100), { kind: 'unsatisfiable' });
    assert.deepEqual(parseByteRange('bytes=50-10', 100), { kind: 'unsatisfiable' });
    assert.deepEqual(parseByteRange('bytes=-0', 100), { kind: 'unsatisfiable' });
    assert.deepEqual(parseByteRange('bytes=0-1,2-3', 100), { kind: 'ignore' });
    assert.deepEqual(parseByteRange('items=0-1', 100), { kind: 'ignore' });
    assert.deepEqual(parseByteRange('bytes=abc-10', 100), { kind: 'ignore' });
    assert.deepEqual(parseByteRange('bytes=99999999999999999999-1', 100), { kind: 'ignore' });
  });

  await check('强 ETag / Last-Modified 与 RFC 9110 If-Range 匹配', () => {
    const v = buildFileValidators({ size: 2048n, mtimeNs: 1_766_912_400_123_456_789n });
    assert.ok(v.etag.startsWith('"') && !v.etag.startsWith('W/'));
    assert.equal(matchesIfRange(undefined, v), true);
    assert.equal(matchesIfRange(v.etag, v), true);
    assert.equal(matchesIfRange(`W/${v.etag}`, v), false);
    assert.equal(matchesIfRange('"different"', v), false);
    assert.equal(matchesIfRange(v.lastModified, v), true);
    assert.equal(matchesIfRange('Mon, 01 Jan 2020 00:00:00 GMT', v), false);
    assert.equal(matchesIfRange('not-a-date', v), false);
  });

  await check('openRegularFileHandle 拒绝符号链与目录、正常打开普通文件', async () => {
    const reg = path.join(TMP, 'plain.txt');
    fs.writeFileSync(reg, 'hello');
    const sym = path.join(TMP, 'plain.link');
    fs.symlinkSync(reg, sym);
    const rOk = await openRegularFileHandle(reg);
    assert.equal(rOk.ok, true);
    await rOk.fh.close();
    const rSym = await openRegularFileHandle(sym);
    assert.deepEqual(rSym, { ok: false, kind: 'forbidden' });
    const rDir = await openRegularFileHandle(TMP);
    assert.deepEqual(rDir, { ok: false, kind: 'not_regular' });
    const rMiss = await openRegularFileHandle(path.join(TMP, 'missing.txt'));
    assert.deepEqual(rMiss, { ok: false, kind: 'not_found' });
  });

  // ── 2. OOXML ZIP 安全边界与位图头解析 ────────────────────────────────────
  await check('ZIP Data Descriptor (0x0008) 兼容（LFH=0 与 LFH=CD），且 bit13 (0x2000) 硬拦截', async () => {
    clearOfficeCdCache();
    const ddZero = path.join(TMP, 'dd-zero.zip');
    fs.writeFileSync(ddZero, makeRawZip([{ name: 'a.txt', data: 'hello-dd', flags: 0x0808, lfhCrc: 0, lfhComp: 0, lfhUncomp: 0 }]));
    const a1 = await openSafeOoxmlArchive(ddZero);
    assert.equal((await a1.readEntryBuffer('a.txt')).toString('utf8'), 'hello-dd');
    await a1.close();

    const ddSame = path.join(TMP, 'dd-same.zip');
    fs.writeFileSync(ddSame, makeRawZip([{ name: 'a.txt', data: 'hello-same', flags: 0x0808 }]));
    const a2 = await openSafeOoxmlArchive(ddSame);
    assert.equal((await a2.readEntryBuffer('a.txt')).toString('utf8'), 'hello-same');
    await a2.close();

    const masked = path.join(TMP, 'masked-bit13.zip');
    fs.writeFileSync(masked, makeRawZip([{ name: 'a.txt', data: 'x', flags: 0x2800 }]));
    await assert.rejects(
      () => openSafeOoxmlArchive(masked),
      (err) => err instanceof OfficeError && err.status === 400 && err.code === 'OFFICE_UNSAFE_ARCHIVE',
    );
  });

  await check('ZIP 尾长垃圾、区间重叠、大小写碰撞、压缩炸弹与路径安全检查', async () => {
    assert.equal(isSafeZipEntryName('word/document.xml'), true);
    assert.equal(isSafeZipEntryName('../evil.xml'), false);
    assert.equal(isSafeZipEntryName('word\\evil.xml'), false);
    assert.equal(isSafeZipEntryName('C:/evil.xml'), false);
    assert.equal(isSafeZipEntryName('word/./a.xml'), false);

    const garbage = path.join(TMP, 'garbage.zip');
    fs.writeFileSync(garbage, makeRawZip([{ name: 'a.txt', data: '1' }], { trailingGarbage: 'EXTRA' }));
    await assert.rejects(
      () => openSafeOoxmlArchive(garbage),
      (err) => err instanceof OfficeError && err.code === 'OFFICE_CORRUPT_ARCHIVE',
    );

    const overlap = path.join(TMP, 'overlap.zip');
    fs.writeFileSync(overlap, makeRawZip([
      { name: 'a.txt', data: '12345' },
      { name: 'b.txt', data: '67890', offsetOverride: 0 },
    ]));
    await assert.rejects(
      () => openSafeOoxmlArchive(overlap),
      (err) => err instanceof OfficeError && err.code === 'OFFICE_UNSAFE_ARCHIVE',
    );

    const bomb = path.join(TMP, 'bomb.zip');
    fs.writeFileSync(bomb, makeRawZip([{ name: 'bomb.txt', data: '0'.repeat(1024 * 1024) }]));
    const ab = await openSafeOoxmlArchive(bomb);
    try {
      await assert.rejects(
        () => ab.readEntryBuffer('bomb.txt'),
        (err) => err instanceof OfficeError && err.code === 'OFFICE_ZIP_BOMB',
      );
    } finally {
      await ab.close();
    }
  });

  await check('位图头解析支持 BMP 正/负高度、拦截 INT32_MIN 与像素超限', () => {
    // 合法 top-down BMP (height = -10)
    const bmp = Buffer.alloc(54);
    bmp.write('BM', 0, 'ascii');
    bmp.writeUInt32LE(40, 14);
    bmp.writeInt32LE(120, 18);
    bmp.writeInt32LE(-80, 22);
    const dims = inspectImageHeader(bmp, 'bmp');
    assert.deepEqual(dims, { w: 120, h: 80, contentType: 'image/bmp' });
    assert.equal(isImageWithinLimits(dims), true);

    // 畸形 INT32_MIN 高度必须拒绝
    bmp.writeInt32LE(-2147483648, 22);
    assert.equal(inspectImageHeader(bmp, 'bmp'), null);

    // 像素边界
    assert.equal(isImageWithinLimits({ w: 4096, h: 3900 }), true);
    assert.equal(isImageWithinLimits({ w: 4097, h: 1 }), false);
    assert.equal(isImageWithinLimits({ w: 4001, h: 4001 }), false);
  });

  // ── 3. 流式 SAX XML 安全边界与防原型污染 ──────────────────────────────────
  await check('XML SAX 流式逐字节 feed、UTF-16LE/BE、实体解码与防原型污染', () => {
    const events = [];
    const p = createXmlSaxParser({
      onOpen: (t) => events.push(['open', t.localName, t.attrs]),
      onText: (s) => events.push(['text', s]),
      onClose: (t) => events.push(['close', t.localName]),
    });
    const xml = Buffer.from('<?xml version="1.0" encoding="UTF-8"?><root __proto__="safe" a="&lt;&#65;&#x42;&gt;">hi</root>', 'utf8');
    // 故意按 1 字节切块喂入，覆盖全部跨 chunk 边界
    for (let i = 0; i < xml.length; i += 1) {
      p.feed(xml.subarray(i, i + 1));
    }
    p.end();
    assert.equal(({}).safe, undefined, '属性字典不得污染 Object.prototype');
    assert.equal(events[0][2].a, '<AB>');
    assert.equal(events[1][1], 'hi');

    // UTF-16LE 正常解析
    const u16Events = [];
    const p16 = createXmlSaxParser({ onText: (s) => u16Events.push(s) });
    const u16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('<?xml version="1.0" encoding="UTF-16"?><r>中文</r>', 'utf16le')]);
    p16.feed(u16);
    p16.end();
    assert.deepEqual(u16Events, ['中文']);
  });

  await check('XML SAX 拦截 NCR 非法字符、自定义实体、DOCTYPE、重复属性与深度超限', () => {
    assert.throws(() => decodeXmlEntities('&#0;'), (e) => e instanceof OfficeError && e.code === 'OFFICE_UNSAFE_XML');
    assert.throws(() => decodeXmlEntities('&#xFFFF;'), (e) => e instanceof OfficeError && e.code === 'OFFICE_UNSAFE_XML');
    assert.throws(() => decodeXmlEntities('&custom;'), (e) => e instanceof OfficeError && e.code === 'OFFICE_UNSAFE_XML');

    const badSamples = [
      '<!DOCTYPE a><a/>',
      '<?xml version="1.0"?><?xml-stylesheet href="a.xsl"?><a/>',
      '<a x="1" x="2"/>',
      `${'<a>'.repeat(65)}${'</a>'.repeat(65)}`,
    ];
    for (const s of badSamples) {
      const p = createXmlSaxParser({});
      assert.throws(() => { p.feed(Buffer.from(s, 'utf8')); p.end(); }, (e) => e instanceof OfficeError && e.code === 'OFFICE_UNSAFE_XML');
    }
  });

  await check('OOXML 关系路径归一化与 URL 协议白名单', () => {
    assert.deepEqual(resolveOoxmlRelTarget('word', 'media/image1.png', ''), { external: false, partPath: 'word/media/image1.png' });
    assert.deepEqual(resolveOoxmlRelTarget('word', '../docProps/core.xml', ''), { external: false, partPath: 'docProps/core.xml' });
    assert.equal(resolveOoxmlRelTarget('word', '../../escape.xml', ''), null);
    assert.deepEqual(resolveOoxmlRelTarget('word', '//evil.example/a.png', ''), { external: true, target: '//evil.example/a.png' });
    assert.equal(sanitizeHttpHref('https://example.com/a'), 'https://example.com/a');
    assert.equal(sanitizeHttpHref('javascript:alert(1)'), null);
    assert.equal(sanitizeHttpHref('mailto:a@b.com'), null);
  });

  // ── 4. DOCX 样式防环 & XLSX 日期/数字/合并逻辑 ───────────────────────────
  await check('DOCX styles.xml 循环继承触发 STYLE_DEPTH_EXCEEDED 且不死循环', async () => {
    const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
    const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    const cycleDocx = path.join(TMP, 'style-cycle.docx');
    fs.writeFileSync(cycleDocx, makeRawZip([
      { name: '[Content_Types].xml', data: '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>' },
      { name: '_rels/.rels', data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>` },
      { name: 'word/_rels/document.xml.rels', data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rS" Type="${R}/styles" Target="styles.xml"/></Relationships>` },
      { name: 'word/styles.xml', data: `<w:styles xmlns:w="${W}"><w:style w:type="paragraph" w:styleId="A"><w:basedOn w:val="B"/></w:style><w:style w:type="paragraph" w:styleId="B"><w:basedOn w:val="A"/></w:style></w:styles>` },
      { name: 'word/document.xml', data: `<w:document xmlns:w="${W}"><w:body><w:p><w:pPr><w:pStyle w:val="A"/></w:pPr><w:r><w:t>cycle-ok</w:t></w:r></w:p></w:body></w:document>` },
    ]));
    const a = await openSafeOoxmlArchive(cycleDocx);
    try {
      const res = await parseDocxArchive(a, { filePath: cycleDocx });
      assert.equal(res.ok, true);
      assert.ok(res.warnings.some((w) => w.code === 'STYLE_DEPTH_EXCEEDED'));
      assert.equal(res.blocks[0].runs[0].text, 'cycle-ok');
    } finally {
      await a.close();
    }
  });

  await check('XLSX 日期基准（1900/1904/闰年60）、数字格式化与防 ReDoS 线性扫描', () => {
    assert.equal(formatExcelDateSerial(1, { date1904: false }), '1900-01-01');
    assert.equal(formatExcelDateSerial(59, { date1904: false }), '1900-02-28');
    assert.equal(formatExcelDateSerial(60, { date1904: false }), '1900-02-29');
    assert.equal(formatExcelDateSerial(61, { date1904: false }), '1900-03-01');
    assert.equal(formatExcelDateSerial(46384, { date1904: false }), '2026-12-28');
    assert.equal(formatExcelDateSerial(0, { date1904: true }), '1904-01-01');
    assert.equal(formatExcelDateSerial(44922, { date1904: true }), '2026-12-28');

    assert.deepEqual(formatExcelNumber(1234.5, 164, '#,##0.00'), { v: '1,234.50', isDate: false });
    assert.deepEqual(formatExcelNumber(0.125, 165, '0.0%'), { v: '12.5%', isDate: false });
    assert.deepEqual(formatExcelNumber(46384, 14, undefined), { v: '2026-12-28', isDate: true });
    // 超长嵌套方括号格式串毫秒内完成（零回溯）
    const t0 = Date.now();
    const evilFmt = `${'['.repeat(500)}#,##0.00${']'.repeat(500)}`;
    formatExcelNumber(42, 200, evilFmt);
    assert.ok(Date.now() - t0 < 50, '恶意格式串必须线性时间完成');

    assert.equal(parseColLetters('A'), 0);
    assert.equal(parseColLetters('AY'), 50);
    assert.deepEqual(parseCellRef('SL1'), { row: 0, col: 505 });
    assert.deepEqual(parseMergeRef('AW1:AZ2'), { r1: 0, c1: 48, r2: 1, c2: 51 });
  });

  await check('XLSX 缺失 sharedStrings 返回 SHARED_STRINGS_UNAVAILABLE 告警而不崩溃', async () => {
    const X = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
    const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    const noSst = path.join(TMP, 'no-sst.xlsx');
    fs.writeFileSync(noSst, makeRawZip([
      { name: '[Content_Types].xml', data: '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>' },
      { name: '_rels/.rels', data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="${R}/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
      { name: 'xl/workbook.xml', data: `<workbook xmlns="${X}" xmlns:r="${R}"><sheets><sheet name="S1" sheetId="1" r:id="rSh1"/></sheets></workbook>` },
      { name: 'xl/_rels/workbook.xml.rels', data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rSh1" Type="${R}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>` },
      { name: 'xl/worksheets/sheet1.xml', data: `<worksheet xmlns="${X}"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData></worksheet>` },
    ]));
    const a = await openSafeOoxmlArchive(noSst);
    try {
      const res = await parseXlsxArchive(a);
      assert.equal(res.ok, true);
      assert.ok(res.warnings.some((w) => w.code === 'SHARED_STRINGS_UNAVAILABLE'));
    } finally {
      await a.close();
    }
  });

  // ── 5. 敏感凭据补齐与前端纯函数 ──────────────────────────────────────────
  await check('isProtectedArtifactPath 覆盖 id_dsa* / id_ecdsa* / .p8 凭据后缀', () => {
    assert.equal(isProtectedArtifactPath('/tmp/ws/id_dsa', null, { home: TMP }), true);
    assert.equal(isProtectedArtifactPath('/tmp/ws/id_ecdsa_prod', null, { home: TMP }), true);
    assert.equal(isProtectedArtifactPath('/tmp/ws/AuthKey.p8', null, { home: TMP }), true);
    assert.equal(isProtectedArtifactPath('/tmp/ws/report.docx', null, { home: TMP }), false);
  });

  await check('前端纯函数 officeMedia.js 与 copyButtonKind({ isOffice: true })', () => {
    assert.equal(officeMediaKind('a.DOCX'), 'docx');
    assert.equal(officeMediaKind('/dir/b.xlsx'), 'xlsx');
    assert.equal(officeMediaKind('track.aac'), 'audio');
    assert.equal(officeMediaKind('track.flac'), 'audio');
    assert.equal(officeMediaKind('clip.ogv'), 'video');
    assert.equal(officeMediaKind('notes.md'), null);
    assert.equal(safeDocxHref('https://example.com/x'), 'https://example.com/x');
    assert.equal(safeDocxHref('javascript:alert(1)'), null);
    assert.equal(colIndexToLabel(0), 'A');
    assert.equal(colIndexToLabel(50), 'AY');
    assert.match(mediaErrorHint(4, 'mp4'), /无法播放/);
    assert.equal(copyButtonKind({ isOffice: true }), null);

    const txt = extractDocxPlainText({
      blocks: [
        { type: 'heading', level: 1, runs: [{ text: '标题' }] },
        { type: 'paragraph', list: { kind: 'bullet', level: 1 }, runs: [{ text: '条目' }] },
        { type: 'table', rows: [{ cells: [{ blocks: [{ type: 'paragraph', runs: [{ text: 'A' }] }] }, { blocks: [{ type: 'paragraph', runs: [{ text: 'B' }] }] }] }] },
      ],
    });
    assert.equal(txt, '标题\n  • 条目\nA\tB');

    const csv = formatSheetPageToCsv({
      rows: [[{ v: 'a,b' }, { v: 'x"y' }, { v: 'ok' }]],
    });
    assert.equal(csv, '"a,b","x""y",ok');
  });

  // ── 6. R1 审查返修回归（3 致命 + 4 重要 + 建议项）────────────────────────
  await check('[R1-致命1] Deflate 熔断与 AbortSignal 中止立即结束、绝不挂起', async () => {
    clearOfficeCdCache();
    // 构造多块 Deflate 炸弹（压缩比 > 100:1），确保熔断在 2s 内立刻 reject 而非挂起
    const multiChunkBomb = path.join(TMP, 'deflate-abort-bomb.zip');
    fs.writeFileSync(multiChunkBomb, makeRawZip([
      { name: 'bomb.xml', data: ' '.repeat(3 * 1024 * 1024) },
    ]));
    const a1 = await openSafeOoxmlArchive(multiChunkBomb);
    try {
      await Promise.race([
        assert.rejects(
          () => a1.readEntryBuffer('bomb.xml'),
          (err) => err instanceof OfficeError && err.code === 'OFFICE_ZIP_BOMB',
        ),
        new Promise((_, rej) => setTimeout(() => rej(new Error('Deflate 熔断挂起超时')), 2000)),
      ]);
    } finally {
      await a1.close();
    }

    // AbortSignal 在流式解压中途触发 abort，必须立即以 OfficeAbortedError 退出
    const bigValid = path.join(TMP, 'deflate-cancel.zip');
    const rawRand = crypto.randomBytes(512 * 1024);
    fs.writeFileSync(bigValid, makeRawZip([{ name: 'data.bin', data: rawRand }]));
    const ac = new AbortController();
    const a2 = await openSafeOoxmlArchive(bigValid, { signal: ac.signal });
    try {
      await Promise.race([
        assert.rejects(
          () => a2.streamEntry('data.bin', () => { ac.abort(); }),
          (err) => err instanceof OfficeAbortedError,
        ),
        new Promise((_, rej) => setTimeout(() => rej(new Error('AbortSignal 中止挂起超时')), 2000)),
      ]);
    } finally {
      await a2.close();
    }
  });

  await check('[R1-致命2] probeEntryHeader 立即截断、计入探头预算，DOCX 超过 128 张唯一图片降级占位', async () => {
    clearOfficeCdCache();
    // 1 MiB 压缩数据做 128 字节探头：实测预算消耗必须 <= 128 字节（绝不解压完整 1 MiB）
    const bigImgZip = path.join(TMP, 'probe-stop.zip');
    const payload = Buffer.alloc(1024 * 1024, 0x41);
    payload[0] = 0x89; payload[1] = 0x50; payload[2] = 0x4e; payload[3] = 0x47;
    fs.writeFileSync(bigImgZip, makeRawZip([{ name: 'word/media/p1.png', data: payload, method: 8 }]));
    const ap = await openSafeOoxmlArchive(bigImgZip);
    try {
      const head = await ap.probeEntryHeader('word/media/p1.png', 128);
      assert.equal(head.length, 128);
      assert.ok(ap.budget.probeTotalOut <= 128, `探头预算消耗应 <= 128，实际 ${ap.budget.probeTotalOut}`);
      assert.ok(ap.budget.totalOut <= 128, `总预算消耗应 <= 128，实际 ${ap.budget.totalOut}`);
      // 模拟单请求探头预算耗尽
      ap.budget.maxProbeTotalOut = 200;
      await assert.rejects(
        () => ap.probeEntryHeader('word/media/p1.png', 128),
        (err) => err instanceof OfficeError && err.code === 'OFFICE_ASSET_TOO_LARGE',
      );
      assert.equal(MAX_OFFICE_PROBE_TOTAL_BYTES, 16 * 1024 * 1024);
    } finally {
      await ap.close();
    }

    // 130 张唯一图片引用：前 128 张正常探测，第 129、130 张降级为 too-large 占位
    const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
    const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64',
    );
    const totalImgs = MAX_DOCX_UNIQUE_IMAGE_PROBES + 2;
    const rels = [];
    const bodyParts = [];
    const mediaEntries = [];
    for (let i = 1; i <= totalImgs; i += 1) {
      rels.push(`<Relationship Id="rImg${i}" Type="${R}/image" Target="media/img${i}.png"/>`);
      bodyParts.push(`<w:p><w:r><w:drawing><a:blip r:embed="rImg${i}"/></w:drawing></w:r></w:p>`);
      mediaEntries.push({ name: `word/media/img${i}.png`, data: tinyPng, method: 0 });
    }
    const manyImgsDocx = path.join(TMP, 'many-imgs-130.docx');
    fs.writeFileSync(manyImgsDocx, makeRawZip([
      { name: '[Content_Types].xml', data: '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>' },
      { name: '_rels/.rels', data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>` },
      { name: 'word/_rels/document.xml.rels', data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels.join('')}</Relationships>` },
      { name: 'word/document.xml', data: `<w:document xmlns:w="${W}" xmlns:r="${R}" xmlns:a="${A}"><w:body>${bodyParts.join('')}</w:body></w:document>` },
      ...mediaEntries,
    ]));
    const am = await openSafeOoxmlArchive(manyImgsDocx);
    try {
      const parsed = await parseDocxArchive(am, { filePath: manyImgsDocx });
      assert.equal(parsed.stats.imageCount, MAX_DOCX_UNIQUE_IMAGE_PROBES);
      assert.equal(parsed.stats.placeholderCount, 2);
      assert.ok(parsed.blocks.slice(-2).every((b) => b.type === 'imagePlaceholder' && b.reason === 'too-large'));
    } finally {
      await am.close();
    }
  });

  await check('[R1-致命3/R3-§1.6/R4] 软链 $HOME、多前导斜杠与跨平台核心凭据恒返 403，/api/files/read 不误拦工作区 .env/secrets.yaml 而 /office/* 仍 403', async () => {
    const realHome = path.join(TMP, 'real-home');
    const symHome = path.join(TMP, 'sym-home');
    const projDir = path.join(realHome, 'proj');
    fs.mkdirSync(path.join(realHome, '.claude-gui'), { recursive: true });
    fs.mkdirSync(path.join(realHome, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(realHome, '.ssh'), { recursive: true });
    fs.mkdirSync(projDir, { recursive: true });
    fs.symlinkSync(realHome, symHome, process.platform === 'win32' ? 'junction' : 'dir');

    const realNet = path.join(realHome, '.claude-gui', 'network.json');
    const realCred = path.join(realHome, '.claude', '.credentials.json');
    const realSettings = path.join(realHome, '.claude', 'settings.json');
    const realSsh = path.join(realHome, '.ssh', 'config');
    const projEnv = path.join(projDir, '.env');
    const projSecrets = path.join(projDir, 'secrets.yaml');
    const sneakyLink = path.join(projDir, 'sneaky.txt');
    fs.writeFileSync(realNet, '{"tokenSecret":"s"}');
    fs.writeFileSync(realCred, '{"oauth":"x"}');
    fs.writeFileSync(realSettings, '{"env":{}}');
    fs.writeFileSync(realSsh, 'Host *');
    fs.writeFileSync(projEnv, 'APP_MODE=local\n');
    fs.writeFileSync(projSecrets, 'demo: true\n');
    let hasSneakyLink = false;
    try {
      fs.symlinkSync(realCred, sneakyLink);
      hasSneakyLink = true;
    } catch (e) {
      if (!(process.platform === 'win32' && (e?.code === 'EPERM' || e?.code === 'EACCES'))) {
        throw e;
      }
    }

    // 1) 纯函数断言：ensureHomeRealCached + isProtectedArtifactPath（用于 /api/files/office/*）
    await ensureHomeRealCached(symHome);
    assert.equal(isProtectedArtifactPath(path.join(symHome, '.claude-gui', 'network.json'), realNet, { home: symHome }), true);
    assert.equal(isProtectedArtifactPath(realNet, realNet, { home: symHome }), true);
    assert.equal(isProtectedArtifactPath(realCred, realCred, { home: symHome }), true);
    assert.equal(isProtectedArtifactPath(realSsh, realSsh, { home: symHome }), true);
    assert.equal(isProtectedArtifactPath(projEnv, projEnv, { home: symHome }), true);
    assert.equal(isProtectedArtifactPath(path.join(realHome, 'notes.txt'), path.join(realHome, 'notes.txt'), { home: symHome }), false);

    // 2) 纯函数断言：ensureFilesHomeRealCached + isProtectedCoreHomeFile（严格限定 7 份核心凭据，供 /api/files/read）
    const cachedHomeState = await ensureFilesHomeRealCached(symHome);
    assert.equal(cachedHomeState.timedOut, false);
    assert.ok(cachedHomeState.real, 'ensureFilesHomeRealCached 应解析并缓存真实家目录');
    for (const rel of PROTECTED_WRITE_RELPATHS) {
      assert.equal(
        isProtectedCoreHomeFile(path.join(symHome, rel), { home: symHome }),
        true,
        `软链家目录核心凭据应被拦截: ${rel}`,
      );
      assert.equal(
        isProtectedCoreHomeFile(path.join(realHome, rel), { home: symHome }),
        true,
        `真实家目录核心凭据应被拦截: ${rel}`,
      );
    }
    // POSIX 多前导斜杠（// / ///）不得误走 Windows UNC 逻辑漏检
    assert.equal(
      isProtectedCoreHomeFile('//tmp/sym-home/.claude-gui/image-providers.json', {
        home: '/tmp/sym-home',
        platform: 'darwin',
      }),
      true,
    );
    assert.equal(
      isProtectedCoreHomeFile('///home/alice/.claude.json', {
        home: '/home/alice',
        platform: 'linux',
      }),
      true,
    );
    // macOS /var <-> /private/var 与 /tmp <-> /private/tmp 别名
    assert.equal(
      isProtectedCoreHomeFile('/var/folders/x/real-home/.claude-gui/network.json', {
        home: '/tmp/sym-home',
        homeReal: '/private/var/folders/x/real-home',
        platform: 'darwin',
      }),
      true,
    );
    assert.equal(
      isProtectedCoreHomeFile('/private/tmp/sym-home/.CLAUDE/.CREDENTIALS.JSON', {
        home: '/tmp/sym-home',
        homeReal: '/private/var/folders/x/real-home',
        platform: 'darwin',
      }),
      true,
    );
    // Windows 盘符大小写、反斜杠与 \\?\ 长路径前缀（8.3 短名由 realpath 规范化后统一落入 homeReal 比对）
    assert.equal(
      isProtectedCoreHomeFile('\\\\?\\c:\\Users\\AliceLong\\.CLAUDE-GUI\\Custom-Providers.json', {
        home: 'C:\\Users\\ALICE~1',
        homeReal: 'C:\\Users\\AliceLong',
        platform: 'win32',
      }),
      true,
    );
    // 工作区普通项目敏感文件名不得被 isProtectedCoreHomeFile 误拦
    for (const allowed of [
      projEnv,
      projSecrets,
      path.join(projDir, '.npmrc'),
      path.join(projDir, 'credentials.json'),
      path.join(projDir, 'server.key'),
      path.join(realHome, '.env'),
    ]) {
      assert.equal(isProtectedCoreHomeFile(allowed, { home: symHome }), false, `不得误拦: ${allowed}`);
    }

    // 3) 真实 Express HTTP 路由端到端断言（隔离进程，HOME/USERPROFILE=symHome，回环随机端口 127.0.0.1:0）
    const probeScript = `
      import assert from 'node:assert/strict';
      import http from 'node:http';
      import path from 'node:path';
      import express from 'express';
      import filesRouter, { PROTECTED_WRITE_RELPATHS } from './server/routes/files.js';

      const symHome = process.env.HOME || process.env.USERPROFILE;
      const realHome = process.env.TEST_REAL_HOME;
      const projDir = process.env.TEST_PROJ_DIR;
      const hasSneakyLink = process.env.TEST_HAS_SNEAKY_LINK === '1';
      const app = express();
      app.use('/api', filesRouter);
      const server = http.createServer(app);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = server.address().port;
      const base = 'http://127.0.0.1:' + port;
      const getJson = async (urlPath) => {
        const res = await fetch(base + urlPath);
        const body = await res.json();
        return { status: res.status, body };
      };
      try {
        // 7 份核心凭据（经软链 HOME 与真实 realHome 路径，含尚未落盘的项）在 GET/HEAD /api/files/read 均恒返 403
        for (const rel of PROTECTED_WRITE_RELPATHS) {
          for (const root of [symHome, realHome]) {
            const target = path.join(root, rel);
            const r1 = await getJson('/api/files/read?path=' + encodeURIComponent(target));
            assert.equal(r1.status, 403, 'read JSON 应 403: ' + target);
            assert.equal(r1.body.code, 'FILE_READ_FORBIDDEN');
            const r2 = await getJson('/api/files/read?raw=1&path=' + encodeURIComponent(target));
            assert.equal(r2.status, 403, 'read raw=1 应 403: ' + target);
            assert.equal(r2.body.code, 'FILE_READ_FORBIDDEN');
            const rh = await fetch(base + '/api/files/read?raw=1&path=' + encodeURIComponent(target), { method: 'HEAD' });
            assert.equal(rh.status, 403, 'HEAD read raw=1 应 403: ' + target);
          }
        }
        // POSIX 多前导斜杠（// / ///）访问未落盘核心凭据亦恒返 403 FILE_READ_FORBIDDEN（绝不回落 404）
        if (process.platform !== 'win32') {
          for (const prefix of ['/', '//']) {
            for (const root of [symHome, realHome]) {
              const target = prefix + path.join(root, '.claude-gui', 'image-providers.json');
              const rd1 = await getJson('/api/files/read?path=' + encodeURIComponent(target));
              assert.equal(rd1.status, 403, '多前导斜杠 read 应 403: ' + target);
              assert.equal(rd1.body.code, 'FILE_READ_FORBIDDEN');
              const rd2 = await getJson('/api/files/read?raw=1&path=' + encodeURIComponent(target));
              assert.equal(rd2.status, 403, '多前导斜杠 raw=1 应 403: ' + target);
              assert.equal(rd2.body.code, 'FILE_READ_FORBIDDEN');
              const rdh = await fetch(base + '/api/files/read?raw=1&path=' + encodeURIComponent(target), { method: 'HEAD' });
              assert.equal(rdh.status, 403, '多前导斜杠 HEAD 应 403: ' + target);
            }
          }
        }
        // macOS /private/var <-> /var 别名访问核心凭据亦恒返 403
        if (process.platform === 'darwin' && realHome.startsWith('/private/var/')) {
          const aliasTarget = path.join(realHome.slice('/private'.length), '.claude-gui', 'network.json');
          const ra = await getJson('/api/files/read?path=' + encodeURIComponent(aliasTarget));
          assert.equal(ra.status, 403);
          assert.equal(ra.body.code, 'FILE_READ_FORBIDDEN');
        }
        // 工作区软链指向核心凭据亦在 safePath 后被 403 拦截（Windows 无符号链权限时仅跳过该子断言）
        if (hasSneakyLink) {
          const rs = await getJson('/api/files/read?path=' + encodeURIComponent(path.join(projDir, 'sneaky.txt')));
          assert.equal(rs.status, 403);
          assert.equal(rs.body.code, 'FILE_READ_FORBIDDEN');
        }

        // 工作区 .env 与 secrets.yaml 经 /api/files/read 正常 200 可读（JSON 与 raw=1），
        // 但经 /api/files/office/docx、/xlsx、/asset 均返 403 OFFICE_FORBIDDEN
        for (const [name, expectedText] of [['.env', 'APP_MODE=local\\n'], ['secrets.yaml', 'demo: true\\n']]) {
          const fp = path.join(projDir, name);
          const okJson = await getJson('/api/files/read?path=' + encodeURIComponent(fp));
          assert.equal(okJson.status, 200, '工作区文件经 /api/files/read 应 200: ' + name);
          assert.equal(okJson.body.content, expectedText);

          const okRaw = await fetch(base + '/api/files/read?raw=1&path=' + encodeURIComponent(fp));
          assert.equal(okRaw.status, 200, '工作区文件经 /api/files/read?raw=1 应 200: ' + name);
          assert.equal(await okRaw.text(), expectedText);

          for (const officeUrl of [
            '/api/files/office/docx?path=' + encodeURIComponent(fp),
            '/api/files/office/xlsx?path=' + encodeURIComponent(fp),
            '/api/files/office/asset?path=' + encodeURIComponent(fp) + '&entry=' + encodeURIComponent('word/media/a.png'),
          ]) {
            const offRes = await getJson(officeUrl);
            assert.equal(offRes.status, 403, '工作区敏感文件经 office 端点应 403: ' + officeUrl);
            assert.equal(offRes.body.code, 'OFFICE_FORBIDDEN');
          }
        }

        // 不存在的普通文件与 .env.missing 保持既有 404 FILE_READ_NOT_FOUND，相对路径保持 400 FILE_READ_INVALID_PATH
        for (const miss of ['missing.txt', '.env.missing']) {
          const rm = await getJson('/api/files/read?path=' + encodeURIComponent(path.join(projDir, miss)));
          assert.equal(rm.status, 404, '不存在普通文件应保持 404: ' + miss);
          assert.equal(rm.body.code, 'FILE_READ_NOT_FOUND');
        }
        const relBad = await getJson('/api/files/read?path=' + encodeURIComponent('proj/.env'));
        assert.equal(relBad.status, 400);
        assert.equal(relBad.body.code, 'FILE_READ_INVALID_PATH');
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    `;
    const realHomeResolved = fs.realpathSync(realHome);
    await execFileAsync(process.execPath, ['--input-type=module', '-e', probeScript], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        HOME: symHome,
        USERPROFILE: symHome,
        TEST_REAL_HOME: realHomeResolved,
        TEST_PROJ_DIR: path.join(realHomeResolved, 'proj'),
        TEST_HAS_SNEAKY_LINK: hasSneakyLink ? '1' : '0',
      },
      timeout: 15_000,
    });
  });

  await check('[R1-重要1/2/建议10] Content_Types 宏伪装拦截、Windows 无盘符路径拒绝与跨 OS 重解析点拦截', async () => {
    // 仅 [Content_Types].xml 声明 macroEnabled（无 vbaProject.bin）也必须被 parseContentTypes 拦截
    const macroCtZip = path.join(TMP, 'macro-ct-only.docx');
    fs.writeFileSync(macroCtZip, makeRawZip([
      { name: '[Content_Types].xml', data: '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.ms-word.document.macroEnabled.main+xml"/></Types>' },
      { name: 'word/media/a.png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47]) },
    ]));
    const amc = await openSafeOoxmlArchive(macroCtZip);
    try {
      await assert.rejects(
        () => parseContentTypes(amc),
        (err) => err instanceof OfficeError && err.code === 'OFFICE_UNSUPPORTED_FORMAT',
      );
    } finally {
      await amc.close();
    }

    // Windows 拒绝无盘符根相对路径
    assert.equal(isStrictAbsoluteOfficePath('\\foo\\a.docx', 'win32'), false);
    assert.equal(isStrictAbsoluteOfficePath('/foo/a.docx', 'win32'), false);
    assert.equal(isStrictAbsoluteOfficePath('C:rel.docx', 'win32'), false);
    assert.equal(isStrictAbsoluteOfficePath('C:\\proj\\a.docx', 'win32'), true);
    assert.equal(isStrictAbsoluteOfficePath('D:/proj/a.xlsx', 'win32'), true);
    assert.equal(isStrictAbsoluteOfficePath('/tmp/a.docx', 'darwin'), true);
    assert.equal(isStrictAbsoluteOfficePath('C:\\proj\\a.docx', 'darwin'), false);

    // Darwin (hostOs=19) symlink 与 Windows NTFS (hostOs=10) reparse point (0x0400) 均拦截
    const darwinSym = path.join(TMP, 'darwin-sym.zip');
    fs.writeFileSync(darwinSym, makeRawZip([{ name: 'word/a.xml', data: 'x', versionMadeBy: (19 << 8) | 30, extAttr: (0o120777 << 16) }]));
    await assert.rejects(
      () => openSafeOoxmlArchive(darwinSym),
      (err) => err instanceof OfficeError && err.code === 'OFFICE_UNSAFE_ARCHIVE',
    );
    const winReparse = path.join(TMP, 'win-reparse.zip');
    fs.writeFileSync(winReparse, makeRawZip([{ name: 'word/a.xml', data: 'x', versionMadeBy: (10 << 8) | 20, extAttr: 0x0400 }]));
    await assert.rejects(
      () => openSafeOoxmlArchive(winReparse),
      (err) => err instanceof OfficeError && err.code === 'OFFICE_UNSAFE_ARCHIVE',
    );
  });

  await check('[R1-重要4/建议9/11] XML 属性/文本超限、前导空白/注释后 <?xml 拦截与非 ISO modified 回落 null', async () => {
    // 超 MAX_XML_ATTR_LEN 与超 MAX_XML_TEXT_LEN 拦截
    const overAttr = `<r a="${'x'.repeat(MAX_XML_ATTR_LEN + 1)}"/>`;
    assert.throws(
      () => { const p = createXmlSaxParser({}); p.feed(Buffer.from(overAttr, 'utf8')); p.end(); },
      (e) => e instanceof OfficeError && e.code === 'OFFICE_UNSAFE_XML',
    );
    const overText = `<r>${'y'.repeat(MAX_XML_TEXT_LEN + 1)}</r>`;
    assert.throws(
      () => { const p = createXmlSaxParser({}); p.feed(Buffer.from(overText, 'utf8')); p.end(); },
      (e) => e instanceof OfficeError && e.code === 'OFFICE_UNSAFE_XML',
    );
    // 前导空白或注释后出现 <?xml 声明必须拒绝
    for (const badLead of [' <?xml version="1.0"?><r/>', '<!-- comment --><?xml version="1.0"?><r/>']) {
      assert.throws(
        () => { const p = createXmlSaxParser({}); p.feed(Buffer.from(badLead, 'utf8')); p.end(); },
        (e) => e instanceof OfficeError && e.code === 'OFFICE_UNSAFE_XML',
      );
    }

    // core.xml 非 ISO 8601 modified 脏值回落 null
    const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
    const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    const dirtyModDocx = path.join(TMP, 'dirty-mod.docx');
    fs.writeFileSync(dirtyModDocx, makeRawZip([
      { name: '[Content_Types].xml', data: '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>' },
      { name: '_rels/.rels', data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="${R}/officeDocument" Target="word/document.xml"/><Relationship Id="r2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>` },
      { name: 'docProps/core.xml', data: '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dcterms="http://purl.org/dc/terms/"><dcterms:modified>yesterday-afternoon</dcterms:modified></cp:coreProperties>' },
      { name: 'word/document.xml', data: `<w:document xmlns:w="${W}"><w:body><w:p><w:r><w:t>ok</w:t></w:r></w:p></w:body></w:document>` },
    ]));
    const adm = await openSafeOoxmlArchive(dirtyModDocx);
    try {
      const parsed = await parseDocxArchive(adm, { filePath: dirtyModDocx });
      assert.equal(parsed.docProps.modified, null);
    } finally {
      await adm.close();
    }
  });
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\ncheck-r330-office-media: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
