#!/usr/bin/env node
// 单测: r329 —— Diff 行号元信息解析、安全代码围栏转义、多文件批注排序与空批注过滤
// Run: node tests/unit/check-r329-diff-annotations.mjs
import assert from 'node:assert/strict';
import {
  parseUnifiedDiffWithLines,
  formatLineRangeLabel,
  extractSelectionSnapshot,
  wrapSafeCodeBlock,
  formatAnnotationsForPrompt,
} from '../../client/src/utils/diffAnnotations.js';

let passed = 0;
let failed = 0;
const test = (name, fn) => {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}\n      ${String(err?.message || err).split('\n').join('\n      ')}`);
  }
};

console.log('r329 Diff 行内批注纯逻辑单测');

test('标准 @@ -a,b +c,d @@ 准确推算 oldLine / newLine 与 L12 / L12-L15 范围标签', () => {
  const diff = [
    '--- a/src/calc.js',
    '+++ b/src/calc.js',
    '@@ -10,5 +12,6 @@ export function calc() {',
    ' const a = 1;',
    '-const b = 2;',
    '+const b = 3;',
    '+const c = 4;',
    ' return a + b;',
    ' }',
  ].join('\n');

  const parsed = parseUnifiedDiffWithLines(diff);
  assert.equal(parsed.fileLabel, 'src/calc.js');
  assert.equal(parsed.adds, 2);
  assert.equal(parsed.dels, 1);

  // rows[0] 为带说明文字的 hunk 标题行，不带真实行号
  assert.equal(parsed.rows[0].type, 'hunk');
  assert.equal(parsed.rows[0].content, 'export function calc() {');

  const codeRows = parsed.rows.filter((r) => r.type !== 'hunk');
  assert.equal(codeRows.length, 6);
  // 第 1 行 ctx: old 10, new 12
  assert.deepEqual([codeRows[0].oldLine, codeRows[0].newLine], [10, 12]);
  // 第 2 行 del: old 11, new null
  assert.deepEqual([codeRows[1].oldLine, codeRows[1].newLine], [11, null]);
  // 第 3 行 add: old null, new 13
  assert.deepEqual([codeRows[2].oldLine, codeRows[2].newLine], [null, 13]);
  // 第 4 行 add: old null, new 14
  assert.deepEqual([codeRows[3].oldLine, codeRows[3].newLine], [null, 14]);
  // 第 5 行 ctx: old 12, new 15
  assert.deepEqual([codeRows[4].oldLine, codeRows[4].newLine], [12, 15]);
  // 第 6 行 ctx: old 13, new 16
  assert.deepEqual([codeRows[5].oldLine, codeRows[5].newLine], [13, 16]);

  assert.equal(formatLineRangeLabel([codeRows[0]]), 'L12');
  assert.equal(formatLineRangeLabel(codeRows.slice(0, 5)), 'L12-L15');
  // 全删除行使用旧行号，绝不虚构 newLine
  assert.equal(formatLineRangeLabel([codeRows[1]]), '旧 L11');

  // 选区跨过 hunk 标题行时自动跳过 hunk 行，只包含代码行
  const snap = extractSelectionSnapshot(parsed.rows, 0, 4);
  assert.equal(snap.lineLabel, 'L12-L14');
  assert.equal(snap.startRowIndex, 1);
  assert.equal(snap.endRowIndex, 4);
  assert.equal(snap.lineCount, 4);
  assert.ok(snap.snippet.includes('-const b = 2;'));
  assert.ok(snap.snippet.includes('+const b = 3;'));
});

test('省略 count 的 @@ -5 +8 @@ 也能准确解析行号', () => {
  const diff = [
    '--- a/foo.txt',
    '+++ b/foo.txt',
    '@@ -5 +8 @@',
    '-old',
    '+new',
  ].join('\n');
  const { rows } = parseUnifiedDiffWithLines(diff);
  assert.equal(rows.length, 2); // 无说明文字的 @@ 不渲染 hunk 行
  assert.equal(rows[0].oldLine, 5);
  assert.equal(rows[0].newLine, null);
  assert.equal(rows[1].oldLine, null);
  assert.equal(rows[1].newLine, 8);
  assert.equal(formatLineRangeLabel(rows), 'L8');
});

test('裸 @@（无绝对行号）按 hunk 内代码行序号标注，绝不虚构绝对行号', () => {
  const diff = [
    '--- a/src/demo.js',
    '+++ b/src/demo.js',
    '@@',
    ' export function calcTotal(items) {',
    '   let total = 0;',
    '   for (const item of items) {',
    '-    total += item.price;',
    '+    total += item.price * item.qty;',
    '   }',
    '-  return total;',
    '+  return Math.round(total * 100) / 100;',
    ' }',
  ].join('\n');

  const { rows } = parseUnifiedDiffWithLines(diff);
  assert.equal(rows.length, 9);
  for (const r of rows) {
    assert.equal(r.oldLine, null, '裸 @@ 不得虚构 oldLine');
    assert.equal(r.newLine, null, '裸 @@ 不得虚构 newLine');
  }

  // 单行（索引 3 → 第 4 行）
  const single = extractSelectionSnapshot(rows, 3, 3);
  assert.equal(single.lineLabel, '变更第 4 行');

  // 多行逆序框选（索引 5 到 3 → 第 4-6 行）
  const multi = extractSelectionSnapshot(rows, 5, 3);
  assert.equal(multi.lineLabel, '变更第 4-6 行');
  assert.equal(multi.startRowIndex, 3);
  assert.equal(multi.endRowIndex, 5);
  assert.ok(multi.snippet.includes('item.price * item.qty'));
});

test('多段无行号 @@ edit #k @@ 跨段框选退回全局连续序号，单段用 hunk 内序号', () => {
  const diff = [
    '--- a/m.js',
    '+++ b/m.js',
    '@@ edit #1 @@',
    '-a',
    '+a1',
    '@@ edit #2 @@',
    '-b',
    '+b1',
  ].join('\n');

  const { rows } = parseUnifiedDiffWithLines(diff);
  // @@ edit #1 @@ 与 @@ edit #2 @@ 后面无尾随说明文字，不渲染 hunk 行；rows 为 4 条代码行
  assert.equal(rows.length, 4);
  const inSecondHunk = extractSelectionSnapshot(rows, 2, 3);
  assert.equal(inSecondHunk.lineLabel, '变更第 1-2 行');

  const acrossHunks = extractSelectionSnapshot(rows, 0, 3);
  assert.equal(acrossHunks.lineLabel, '变更第 1-4 行');
  assert.equal(acrossHunks.lineCount, 4);
});

test('代码围栏安全转义：片段内含 ``` 与 ```` 时自动升级围栏反引号长度', () => {
  const plain = wrapSafeCodeBlock('+const x = 1;', 'diff');
  assert.ok(plain.startsWith('```diff\n'));
  assert.ok(plain.endsWith('\n```'));

  const withTriple = wrapSafeCodeBlock('+const md = "```js\\ncode\\n```";', 'diff');
  assert.ok(withTriple.startsWith('````diff\n'), '含 3 反引号须升至 4 反引号围栏');
  assert.ok(withTriple.endsWith('\n````'));
  assert.ok(withTriple.includes('```js'), '原始代码内容保持完整未破坏');

  const withQuad = wrapSafeCodeBlock('````\nhello\n````', 'diff');
  assert.ok(withQuad.startsWith('`````diff\n'), '含 4 反引号须升至 5 反引号围栏');
  assert.ok(withQuad.endsWith('\n`````'));
});

test('多文件汇总排序、同文件按行序排列与空批注过滤', () => {
  const out = formatAnnotationsForPrompt([
    null,
    undefined,
    { filePath: 'src/b.js', lineLabel: 'L99', comment: '   ', snippet: '+x' },
    { filePath: 'src/b.js', lineLabel: 'L20', startLine: 20, startRowIndex: 8, comment: '后出现但靠后的行', snippet: '+const z = 2;', createdAt: 100 },
    { filePath: 'src/a.js', lineLabel: 'L12-L15', startLine: 12, startRowIndex: 3, comment: '文件 A 第 2 条', snippet: '+foo()', createdAt: 200 },
    { filePath: 'src/b.js', lineLabel: 'L5', startLine: 5, startRowIndex: 1, comment: '文件 B 第 1 条', snippet: '+const y = ```raw```;', createdAt: 300 },
    { filePath: 'src/a.js', lineLabel: 'L2', startLine: 2, startRowIndex: 0, comment: '文件 A 第 1 条', snippet: '-old()', createdAt: 400 },
  ]);

  // 空批注被过滤
  assert.ok(!out.includes('L99'));
  // 文件按路径字典序排列：src/a.js 在 src/b.js 之前
  const idxA = out.indexOf('### `src/a.js`');
  const idxB = out.indexOf('### `src/b.js`');
  assert.ok(idxA >= 0 && idxB > idxA, 'src/a.js 应排在 src/b.js 之前');

  // 同文件内按行号升序排列
  assert.ok(out.indexOf('文件 A 第 1 条') < out.indexOf('文件 A 第 2 条'), 'A 文件 L2 应排在 L12-L15 之前');
  assert.ok(out.indexOf('文件 B 第 1 条') < out.indexOf('后出现但靠后的行'), 'B 文件 L5 应排在 L20 之前');

  // 内含三反引号的片段自动用四反引号包裹
  assert.ok(out.includes('````diff\n+const y = ```raw```;\n````'));
});

test('全部为空批注或空数组时返回空字符串', () => {
  assert.equal(formatAnnotationsForPrompt([]), '');
  assert.equal(formatAnnotationsForPrompt(null), '');
  assert.equal(formatAnnotationsForPrompt([{ filePath: 'a.js', comment: '   \n\t ' }]), '');
});

console.log(failed ? `\n${passed} 通过，${failed} 失败` : `\n全部通过 (${passed}/${passed})`);
process.exit(failed ? 1 : 0);
