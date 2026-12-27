#!/usr/bin/env node
// r311 白盒单测: computeMemoryIndexStats 边界与 UTF-8 多字节统计校验
// Run: node tests/unit/check-r311-memory-index.mjs
import assert from 'node:assert/strict';
import {
  MEMORY_INDEX_MAX_LINES,
  MEMORY_INDEX_MAX_BYTES,
  computeMemoryIndexStats,
} from '../../server/routes/memory.js';

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push(true);
    console.log(`  ok  ${name}`);
  } catch (e) {
    results.push(false);
    console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 4).join('\n       ')}`);
  }
}

check('常量契约: 200 行 / 25,000 字节', () => {
  assert.equal(MEMORY_INDEX_MAX_LINES, 200);
  assert.equal(MEMORY_INDEX_MAX_BYTES, 25_000);
});

check('文件不存在(exists=false): 即使传非空串也归零且不截断', () => {
  assert.deepEqual(computeMemoryIndexStats('', false), {
    exists: false,
    lines: 0,
    bytes: 0,
    lineLimit: 200,
    byteLimit: 25_000,
    overLineLimit: false,
    overByteLimit: false,
    truncated: false,
  });
  assert.deepEqual(computeMemoryIndexStats('a\nb\n', false), {
    exists: false,
    lines: 0,
    bytes: 0,
    lineLimit: 200,
    byteLimit: 25_000,
    overLineLimit: false,
    overByteLimit: false,
    truncated: false,
  });
});

check('空文件(exists=true, 空串): lines=0, bytes=0, truncated=false', () => {
  assert.deepEqual(computeMemoryIndexStats('', true), {
    exists: true,
    lines: 0,
    bytes: 0,
    lineLimit: 200,
    byteLimit: 25_000,
    overLineLimit: false,
    overByteLimit: false,
    truncated: false,
  });
});

check('换行边界: 无尾换行、单尾换行、双尾换行、仅单个换行符、CRLF', () => {
  assert.equal(computeMemoryIndexStats('a\nb', true).lines, 2);
  assert.equal(computeMemoryIndexStats('a\nb\n', true).lines, 2);
  assert.equal(computeMemoryIndexStats('a\nb\n\n', true).lines, 3);

  const singleLf = computeMemoryIndexStats('\n', true);
  assert.equal(singleLf.lines, 1);
  assert.equal(singleLf.bytes, 1);

  const singleCrlf = computeMemoryIndexStats('\r\n', true);
  assert.equal(singleCrlf.lines, 1);
  assert.equal(singleCrlf.bytes, 2);

  const crlfNoTrail = computeMemoryIndexStats('a\r\nb', true);
  assert.equal(crlfNoTrail.lines, 2);
  assert.equal(crlfNoTrail.bytes, 4);

  const crlfTrail = computeMemoryIndexStats('a\r\nb\r\n', true);
  assert.equal(crlfTrail.lines, 2);
  assert.equal(crlfTrail.bytes, 6);

  const crlfDoubleTrail = computeMemoryIndexStats('a\r\nb\r\n\r\n', true);
  assert.equal(crlfDoubleTrail.lines, 3);
  assert.equal(crlfDoubleTrail.bytes, 8);
});

check('行数边界: 200 行不超限、201 行超行限', () => {
  const s200 = `${Array.from({ length: 200 }, (_, i) => `l${i}`).join('\n')}\n`;
  const r200 = computeMemoryIndexStats(s200, true);
  assert.equal(r200.lines, 200);
  assert.equal(r200.overLineLimit, false);
  assert.equal(r200.overByteLimit, false);
  assert.equal(r200.truncated, false);

  const s201 = `${Array.from({ length: 201 }, (_, i) => `l${i}`).join('\n')}\n`;
  const r201 = computeMemoryIndexStats(s201, true);
  assert.equal(r201.lines, 201);
  assert.equal(r201.overLineLimit, true);
  assert.equal(r201.overByteLimit, false);
  assert.equal(r201.truncated, true);
});

check('字节边界: 25,000 字节不超限、25,001 字节超字节限', () => {
  const exact = 'a'.repeat(25_000);
  const rExact = computeMemoryIndexStats(exact, true);
  assert.equal(rExact.lines, 1);
  assert.equal(rExact.bytes, 25_000);
  assert.equal(rExact.overLineLimit, false);
  assert.equal(rExact.overByteLimit, false);
  assert.equal(rExact.truncated, false);

  const over = 'a'.repeat(25_001);
  const rOver = computeMemoryIndexStats(over, true);
  assert.equal(rOver.lines, 1);
  assert.equal(rOver.bytes, 25_001);
  assert.equal(rOver.overLineLimit, false);
  assert.equal(rOver.overByteLimit, true);
  assert.equal(rOver.truncated, true);
});

check('多字节 UTF-8 中文: 字符数 < 25,000 但字节数 > 25,000 时正确判超字节限', () => {
  // 每个常用汉字 3 字节: 8333 个字 = 24,999 字节(不超), 8334 个字 = 25,002 字节(超)
  const okZh = '中'.repeat(8333);
  assert.equal(okZh.length, 8333);
  const rOk = computeMemoryIndexStats(okZh, true);
  assert.equal(rOk.bytes, 24_999);
  assert.equal(rOk.overByteLimit, false);
  assert.equal(rOk.truncated, false);

  const overZh = '中'.repeat(8334);
  const rOver = computeMemoryIndexStats(overZh, true);
  assert.equal(rOver.bytes, 25_002);
  assert.equal(rOver.lines, 1);
  assert.equal(rOver.overLineLimit, false);
  assert.equal(rOver.overByteLimit, true);
  assert.equal(rOver.truncated, true);
});

check('同时超行且超字节: 两项布尔值均为 true', () => {
  const both = `${Array.from({ length: 201 }, () => '测'.repeat(50)).join('\n')}\n`;
  const r = computeMemoryIndexStats(both, true);
  assert.equal(r.lines, 201);
  assert.ok(r.bytes > 25_000);
  assert.equal(r.overLineLimit, true);
  assert.equal(r.overByteLimit, true);
  assert.equal(r.truncated, true);
});

const failed = results.filter((x) => !x).length;
console.log(`\ncheck-r311-memory-index: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
