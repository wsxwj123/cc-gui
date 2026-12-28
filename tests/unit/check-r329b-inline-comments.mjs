#!/usr/bin/env node
// 单测: r329b —— 文件浏览器与产物抽屉统一 1A 行内评论纯逻辑白盒校验
// 覆盖清洗/原型污染防御、2000/4000 字符截断、100 条上限、扩展名围栏映射、
// 自适应反引号围栏、单条与多条汇总格式、Windows 路径显示与跨会话路由隔离。
// Run: node tests/unit/check-r329b-inline-comments.mjs
import assert from 'node:assert/strict';
import {
  MAX_INLINE_COMMENTS_PER_SESSION,
  MAX_INLINE_COMMENT_LEN,
  MAX_INLINE_SNIPPET_LEN,
  fenceLangForFile,
  normalizeDisplayPath,
  formatCodeLineRangeLabel,
  normalizeInlineComment,
  clampInlineComments,
  sanitizeStoredInlineComments,
  formatSingleInlineComment,
  formatInlineCommentsForPrompt,
  inlineCommentSessionKey,
  resolveInlineComposerTarget,
} from '../../client/src/utils/inlineComments.js';
import { HOME_DRAFT_KEY } from '../../client/src/utils/steerQueue.js';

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

console.log('r329b 文件与产物行内评论纯逻辑单测');

test('扩展名映射围栏语言：常见后缀、大小写、Windows 路径与原型键防御', () => {
  assert.equal(fenceLangForFile('src/pricing.js'), 'js');
  assert.equal(fenceLangForFile('src/App.JSX'), 'js');
  assert.equal(fenceLangForFile('C:\\repo\\src\\utils\\helper.ts'), 'ts');
  assert.equal(fenceLangForFile('C:\\repo\\ui\\View.tsx'), 'ts');
  assert.equal(fenceLangForFile('docs/design-spec.md'), 'md');
  assert.equal(fenceLangForFile('scripts/eval.py'), 'py');
  assert.equal(fenceLangForFile('package.json'), 'json');
  assert.equal(fenceLangForFile('styles/theme.css'), 'css');
  assert.equal(fenceLangForFile('public/index.html'), 'html');
  assert.equal(fenceLangForFile('Makefile'), '');
  assert.equal(fenceLangForFile('.gitignore'), '');
  assert.equal(fenceLangForFile('notes.unknownext'), '');
  // 原型链键不得被命中返回函数或异常值
  assert.equal(fenceLangForFile('evil.__proto__'), '');
  assert.equal(fenceLangForFile('evil.constructor'), '');
  assert.equal(fenceLangForFile('evil.toString'), '');
  assert.equal(fenceLangForFile(''), '');
  assert.equal(fenceLangForFile(null), '');
});

test('Windows 路径与 POSIX 路径显示规范化与相对路径裁剪', () => {
  assert.equal(
    normalizeDisplayPath('C:\\Users\\Demo\\Repo\\src\\pricing.js', 'c:\\users\\demo\\repo'),
    'src/pricing.js',
  );
  assert.equal(
    normalizeDisplayPath('D:\\Work\\App\\docs\\guide.md', 'D:\\Work\\App\\'),
    'docs/guide.md',
  );
  assert.equal(
    normalizeDisplayPath('/tmp/ws/src/pricing.js', '/tmp/ws'),
    'src/pricing.js',
  );
  assert.equal(
    normalizeDisplayPath('C:\\External\\other.py', 'C:\\Repo'),
    'C:/External/other.py',
  );
});

test('行号范围标签：单行、多行、逆序修正与选段回落', () => {
  assert.equal(formatCodeLineRangeLabel(3), 'L3');
  assert.equal(formatCodeLineRangeLabel(3, 5), 'L3-L5');
  assert.equal(formatCodeLineRangeLabel(8, 4), 'L4-L8');
  assert.equal(formatCodeLineRangeLabel(null, null), '选段');
  assert.equal(formatCodeLineRangeLabel(0, 0), '选段');
});

test('评论清洗、原型污染防御、2000 字符与 4000 字符截断', () => {
  // 通过 JSON.parse 构造含真实 "__proto__" 自有属性的脏对象，验证不被透传污染
  const polluted = JSON.parse('{"id":"c1","filePath":"src/a.js","comment":"校验边界","snippet":"a\\r\\nb","__proto__":{"polluted":true},"extra":"ignored"}');
  const norm = normalizeInlineComment(polluted, { requireId: true });
  assert.ok(norm);
  assert.equal(norm.id, 'c1');
  assert.equal(norm.snippet, 'a\nb');
  assert.equal(Object.hasOwn(norm, '__proto__'), false);
  assert.equal(Object.hasOwn(norm, 'extra'), false);
  assert.equal(({}).polluted, undefined);

  // 非法项过滤
  assert.equal(normalizeInlineComment(null), null);
  assert.equal(normalizeInlineComment([]), null);
  assert.equal(normalizeInlineComment({ id: 'c2', comment: '   \n\t  ' }), null);
  assert.equal(normalizeInlineComment({ comment: '无 id' }, { requireId: true }), null);

  // 2000 字评论截断 & 4000 字片段截断
  const longComment = '评'.repeat(MAX_INLINE_COMMENT_LEN + 320);
  const longSnippet = 'x'.repeat(MAX_INLINE_SNIPPET_LEN + 250);
  const clipped = normalizeInlineComment({
    id: 'c-long',
    filePath: 'src/long.js',
    startLine: 10,
    endLine: 6,
    comment: `  ${longComment}  `,
    snippet: longSnippet,
  });
  assert.equal(clipped.comment.length, MAX_INLINE_COMMENT_LEN);
  assert.equal(clipped.startLine, 6);
  assert.equal(clipped.endLine, 10);
  assert.equal(clipped.lineLabel, 'L6-L10');
  assert.ok(clipped.snippet.startsWith('x'.repeat(MAX_INLINE_SNIPPET_LEN)));
  assert.ok(clipped.snippet.endsWith('\n…(已截断)'));
});

test('单会话 100 条上限裁剪与 sessionStorage 脏数据清洗', () => {
  const raw = [
    null,
    { comment: '缺 id 应过滤' },
    { id: '   ', comment: '空白 id 应过滤' },
    ...Array.from({ length: MAX_INLINE_COMMENTS_PER_SESSION + 18 }, (_, i) => ({
      id: `ic-${i}`,
      filePath: 'src/pricing.js',
      startLine: i + 1,
      comment: `第 ${i} 条评论`,
    })),
  ];
  const stored = sanitizeStoredInlineComments(raw);
  assert.equal(stored.length, MAX_INLINE_COMMENTS_PER_SESSION);
  assert.equal(stored[0].id, 'ic-18');
  assert.equal(stored[stored.length - 1].id, `ic-${MAX_INLINE_COMMENTS_PER_SESSION + 17}`);

  const customCap = clampInlineComments(stored, 10);
  assert.equal(customCap.length, 10);
  assert.equal(customCap[0].id, `ic-${MAX_INLINE_COMMENTS_PER_SESSION + 8}`);
});

test('单条直接填入格式化：含行号/选段、扩展名语言与自适应反引号围栏', () => {
  const singleCode = formatSingleInlineComment({
    filePath: 'src/pricing.js',
    startLine: 4,
    endLine: 4,
    snippet: 'return Math.round(discounted * 100) / 100;',
    comment: '这里建议保留银行家舍入',
  });
  assert.ok(singleCode.includes('`src/pricing.js`'));
  assert.ok(singleCode.includes('**L4**'));
  assert.ok(singleCode.includes('这里建议保留银行家舍入'));
  assert.ok(singleCode.includes('```js\nreturn Math.round(discounted * 100) / 100;\n```'));

  // 片段内含三反引号且路径含反引号时自动升级反引号围栏长度
  const fenced = formatSingleInlineComment({
    filePath: 'docs/spec`v1.md',
    lineLabel: '选段',
    snippet: '示例：\n```js\nconst a = 1;\n```',
    comment: '补充边界说明',
  });
  assert.ok(fenced.includes('``docs/spec`v1.md``'), '路径含反引号须升至双反引号');
  assert.ok(fenced.includes('**选段**'));
  assert.ok(fenced.includes('````md\n示例：\n```js\nconst a = 1;\n```\n````'), '代码含三反引号须升至四反引号围栏');

  assert.equal(formatSingleInlineComment({ filePath: 'a.js', comment: '   ' }), '');
});

test('多条攒批汇总格式化：跨文件字典序分组、同文件行序与选段排序、Windows 路径清洗', () => {
  const out = formatInlineCommentsForPrompt([
    null,
    { filePath: 'src/b.py', startLine: 9, comment: '   ' },
    { filePath: 'C:\\repo\\docs\\guide.md', lineLabel: '选段', snippet: '保留两位小数', comment: '明确舍入规则', createdAt: 300 },
    { filePath: 'src/pricing.js', startLine: 12, endLine: 15, snippet: 'const x = 1;', comment: '第 12-15 行建议提取常量', createdAt: 100 },
    { filePath: 'src/pricing.js', startLine: 3, endLine: 3, snippet: 'const discounted = amount * (1 - rate);', comment: '需要校验 rate 范围', createdAt: 200 },
    { filePath: 'src/pricing.js', lineLabel: '选段', snippet: '````\nquad\n````', comment: '四反引号转义检查', createdAt: 50 },
  ]);

  assert.ok(!out.includes('src/b.py'));
  // Windows 反斜杠转换为正斜杠
  assert.ok(out.includes('### `C:/repo/docs/guide.md`'));
  // C:/repo/docs/guide.md 字典序在 src/pricing.js 之前
  assert.ok(out.indexOf('### `C:/repo/docs/guide.md`') < out.indexOf('### `src/pricing.js`'));

  // 同文件内按行号升序：L3 -> L12-L15 -> 选段
  const idxL3 = out.indexOf('**L3**：需要校验 rate 范围');
  const idxL12 = out.indexOf('**L12-L15**：第 12-15 行建议提取常量');
  const idxSel = out.indexOf('**选段**：四反引号转义检查');
  assert.ok(idxL3 > 0 && idxL12 > idxL3 && idxSel > idxL12);

  // 内含四反引号须升至五反引号围栏
  assert.ok(out.includes('`````js\n````\nquad\n````\n`````'));
  assert.equal(formatInlineCommentsForPrompt([]), '');
});

test('会话隔离键与 composer 回填路由：活动会话、首页 HOME_DRAFT_KEY 与锁定拒错填', () => {
  assert.equal(inlineCommentSessionKey({ sessionId: 'sid-a' }), 'sid-a');
  assert.equal(inlineCommentSessionKey({ activeSession: { projectHash: 'p1', draftId: 'd1-1' } }), 'draft-p1-d1-1');
  assert.equal(inlineCommentSessionKey({}), HOME_DRAFT_KEY);

  const sA = { sessionId: 'sid-a', projectHash: 'p1' };
  const sB = { sessionId: 'sid-b', projectHash: 'p1' };

  // 正常打开的会话命中
  assert.deepEqual(
    resolveInlineComposerTarget({
      sessionId: 'sid-a',
      paneSessions: [sA],
      paneCount: 1,
      activeTabIndex: 0,
      selectedSession: sA,
    }),
    { matched: true, targetKey: 'sid-a', reason: 'focused-pane' },
  );

  // 锁定面板在会话 A，但主区切到了会话 B → 严禁错填到 B
  assert.deepEqual(
    resolveInlineComposerTarget({
      sessionId: 'sid-a',
      isLocked: true,
      paneSessions: [sB],
      paneCount: 1,
      activeTabIndex: 0,
      selectedSession: sB,
    }),
    { matched: false, targetKey: null, reason: 'session-not-open' },
  );

  // 未锁定且位于新会话首页（无打开窗格）→ 精确落 HOME_DRAFT_KEY
  assert.deepEqual(
    resolveInlineComposerTarget({
      sessionId: null,
      activeSession: null,
      isLocked: false,
      paneSessions: [null],
      paneCount: 1,
      activeTabIndex: 0,
      selectedSession: null,
    }),
    { matched: true, targetKey: HOME_DRAFT_KEY, reason: 'home-draft' },
  );
});

console.log(failed ? `\n${passed} 通过，${failed} 失败` : `\n全部通过 (${passed}/${passed})`);
process.exit(failed ? 1 : 0);
