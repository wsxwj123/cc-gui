#!/usr/bin/env node
// r303 PKG-3 单测：Markdown 目录提取、稳定去重 slug、rehype 锚点插件、offsetParent 累加偏移、
// O(log N) 二分 ScrollSpy，以及 MarkdownRenderer 真实组件（esbuild + react-dom/server + React 19 createRoot）
// 零回归一致与 R1 全部 5 项缺陷回归测试。
// node tests/unit/check-r303-markdown-toc.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import {
  extractMarkdownToc,
  createSlugger,
  slugifyHeading,
  stripInlineMarkdown,
  extractHeadingText,
  createRehypeTocPlugin,
  relativeOffsetTop,
  findActiveTocId,
} from '../../client/src/utils/markdownToc.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const clientDir = join(root, 'client');
const requireCjs = createRequire(import.meta.url);

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
}

async function testAsync(name, fn) {
  await fn();
  passed += 1;
}

// ── 1. slugifyHeading 与 createSlugger ──────────────────────────────────────────────
test('slugifyHeading: 支持中英文、数字、下划线与符号归一化', () => {
  assert.equal(slugifyHeading('1. 架构总览 & 设计'), '1-架构总览-设计');
  assert.equal(slugifyHeading('Hello, World! (v2.0)'), 'hello-world-v2-0');
  assert.equal(slugifyHeading('get_user_name_by_id'), 'get_user_name_by_id');
  assert.equal(slugifyHeading('  React / JSX 沙箱  '), 'react-jsx-沙箱');
  assert.equal(slugifyHeading('!!! --- ???'), 'section');
  assert.equal(slugifyHeading(''), 'section');
});

test('createSlugger: 重复标题依次追加 -2/-3 且与既有后缀标题零碰撞', () => {
  const s1 = createSlugger();
  assert.deepEqual(
    ['概述', '概述', '概述', 'API', 'api'].map((t) => s1(t)),
    ['概述', '概述-2', '概述-3', 'api', 'api-2'],
  );

  // 碰撞场景 1：foo -> foo-2 -> foo 不可重复产出 foo-2
  const s2 = createSlugger();
  assert.deepEqual(
    ['foo', 'foo-2', 'foo'].map((t) => s2(t)),
    ['foo', 'foo-2', 'foo-3'],
  );

  // 碰撞场景 2：foo -> foo -> foo-2 不可重复产出 foo-2
  const s3 = createSlugger();
  assert.deepEqual(
    ['foo', 'foo', 'foo-2'].map((t) => s3(t)),
    ['foo', 'foo-2', 'foo-2-2'],
  );

  // 纯符号标题多次出现同样唯一去重
  const s4 = createSlugger();
  assert.deepEqual(['!!!', '???'].map((t) => s4(t)), ['section', 'section-2']);
});

// ── 2. stripInlineMarkdown（含 BUG-PKG3-03 未定义引用链接保护） ───────────────────────
test('stripInlineMarkdown: 剥离行内格式、保护词中下划线与仅剥离已定义引用链接', () => {
  assert.equal(
    stripInlineMarkdown('**Bold** *Italic* ***Both*** ~~Strike~~ ~Single~'),
    'Bold Italic Both Strike Single',
  );
  assert.equal(
    stripInlineMarkdown('Calling `foo_bar*baz*` and `` `inner` `` and `\\*esc\\*`'),
    'Calling foo_bar*baz* and `inner` and \\*esc\\*',
  );
  assert.equal(
    stripInlineMarkdown('See [**Docs** `a_b*c*` ![Logo](logo.png)](https://example.com/a(b) "t")'),
    'See Docs a_b*c* Logo',
  );
  // BUG-PKG3-03：未传 refLabels 时未定义引用 [a][b] 必须原样保留
  assert.equal(stripInlineMarkdown('比较 matrix[0][1] 性能'), '比较 matrix[0][1] 性能');
  assert.equal(stripInlineMarkdown('标签 [WIP][RFC] 提案'), '标签 [WIP][RFC] 提案');
  assert.equal(stripInlineMarkdown('图 ![Unknown][nope] 说明'), '图 ![Unknown][nope] 说明');

  // 仅命中 refLabels 集合时才按引用链接/图片剥离（且 [0] 已定义 [1] 未定义时 [0][1] 不误回退 shortcut）
  const defined = new Set(['arch', 'ic', '0']);
  assert.equal(
    stripInlineMarkdown(
      'Ref [架构][arch] and [arch][] and [arch] and ![图标][ic] and ![ic][] and matrix[0][1] and <https://a.com> and <hi@a.com>',
      { refLabels: defined },
    ),
    'Ref 架构 and arch and arch and 图标 and ic and matrix[0][1] and https://a.com and hi@a.com',
  );
  assert.equal(
    stripInlineMarkdown('snake get_user_name_by_id and _italic_ and __bold__'),
    'snake get_user_name_by_id and italic and bold',
  );
  assert.equal(
    stripInlineMarkdown('Escape \\*star\\* \\#hash \\[ok\\] and &amp; &#39; &#x2605;'),
    "Escape *star* #hash [ok] and & ' ★",
  );
  assert.equal(
    stripInlineMarkdown('复杂度 $O(\\log N)$ 与 $$E=mc^2$$'),
    '复杂度 O(\\log N) 与 E=mc^2',
  );
});

// ── 3. extractMarkdownToc：围栏代码块、块级数学 $$、块级 HTML、ATX、Setext、引用定义 ──
test('extractMarkdownToc: 完整跳过反引号/波浪线围栏代码块、缩进代码块与多行注释', () => {
  const md = [
    '# 真实 H1',
    '```python',
    '# python comment',
    '## fake h2',
    'Fake Setext',
    '===',
    '```',
    '````markdown',
    '```',
    '# still inside 4-backtick fence',
    '```',
    '````',
    '~~~bash',
    '# bash comment in tilde fence',
    '```',
    '## still inside tilde fence',
    '~~~',
    '~~~~sh',
    '~~~',
    '# still inside 4-tilde fence',
    '~~~~',
    '    # 4-space indented code comment',
    '\t## tab indented code comment',
    '<!--',
    '# comment inside html comment',
    '-->',
    '## 真实 H2',
    '```js',
    '# unclosed fence till EOF',
    '### should not be extracted',
  ].join('\n');

  const toc = extractMarkdownToc(md);
  assert.deepEqual(
    toc.map(({ id, level, text }) => ({ id, level, text })),
    [
      { id: '真实-h1', level: 1, text: '真实 H1' },
      { id: '真实-h2', level: 2, text: '真实 H2' },
    ],
  );
});

test('BUG-PKG3-01: extractMarkdownToc 跳过块级数学 $$ ... $$ 内所有 # 与 Setext 下划线，放行单行 $$', () => {
  const md = [
    '# 真实前置',
    '',
    '$$',
    '# macro',
    '$$',
    '',
    '  $$',
    'a + b',
    '===',
    '  $$',
    '',
    '$$ meta',
    'c + d',
    '---',
    '$$',
    '',
    '$$$',
    '# triple dollar math',
    '$$$',
    '',
    '$$E = mc^2$$',
    '# 单行公式后标题',
    '',
    '$$a + b$$',
    '---',
    '',
    '# macro',
  ].join('\n');

  const toc = extractMarkdownToc(md);
  assert.deepEqual(
    toc.map(({ id, level, text }) => ({ id, level, text })),
    [
      { id: '真实前置', level: 1, text: '真实前置' },
      { id: '单行公式后标题', level: 1, text: '单行公式后标题' },
      { id: 'a-b', level: 2, text: 'a + b' },
      { id: 'macro', level: 1, text: 'macro' }, // 绝不可漂移成 macro-2
    ],
  );
});

test('BUG-PKG3-05: extractMarkdownToc 跳过 CommonMark Type 1 与 Type 6 块级 HTML 内的 #', () => {
  const md = [
    '<div>',
    '# inside div',
    '</div>',
    '# immediately after div no blank',
    '',
    '# outside div',
    '',
    '<pre>',
    '',
    '# inside pre after blank',
    '',
    '</pre>',
    '# real after pre',
    '',
    '<details>',
    '<summary>折叠</summary>',
    '## inside details',
    '</details>',
    '',
    '<section>',
    '### inside section',
    '</section>',
    '',
    '<article>',
    '#### inside article',
    '</article>',
    '',
    '<aside>',
    '## inside aside',
    '</aside>',
    '',
    '<table>',
    '<tr><td>',
    '## inside table',
    '</td></tr>',
    '</table>',
    '',
    '<script>',
    '# inside script',
    '</script>',
    '<style>',
    '# inside style',
    '</style>',
    '## 最终可见标题',
  ].join('\n');

  const toc = extractMarkdownToc(md);
  assert.deepEqual(
    toc.map(({ id, level, text }) => ({ id, level, text })),
    [
      { id: 'outside-div', level: 1, text: 'outside div' },
      { id: 'real-after-pre', level: 1, text: 'real after pre' },
      { id: '最终可见标题', level: 2, text: '最终可见标题' },
    ],
  );
});

test('BUG-PKG3-03: extractMarkdownToc 预扫描引用定义，保留未定义 [a][b]，忽略代码块内伪定义', () => {
  const md = [
    '# 比较 matrix[0][1] 性能',
    '## 标签 [WIP][RFC] 提案',
    '### 已定义 [架构文档][Arch Ref] 与 [Short][] 和 ![图标][IC]',
    '#### 伪定义 [Fake][fake-ref]',
    '',
    '[arch   ref]: https://example.com/arch',
    '[short]:',
    '  https://example.com/short',
    '[ic]: https://example.com/icon.png',
    '[0]: https://example.com/zero',
    '',
    '```md',
    '[fake-ref]: https://example.com/fake',
    '```',
  ].join('\n');

  const toc = extractMarkdownToc(md);
  assert.deepEqual(
    toc.map(({ id, level, text }) => ({ id, level, text })),
    [
      { id: '比较-matrix-0-1-性能', level: 1, text: '比较 matrix[0][1] 性能' },
      { id: '标签-wip-rfc-提案', level: 2, text: '标签 [WIP][RFC] 提案' },
      { id: '已定义-架构文档-与-short-和-图标', level: 3, text: '已定义 架构文档 与 Short 和 图标' },
      { id: '伪定义-fake-fake-ref', level: 4, text: '伪定义 [Fake][fake-ref]' },
    ],
  );
});

test('extractMarkdownToc: ATX H1-H4 与忽略 H5-H6 / 非法井号 / 尾部 closing # / CRLF', () => {
  const md = [
    '# 一级标题',
    '  ## 二级标题 ##  ',
    '   ### 三级 C# 与 \\#转义 ###',
    '#### 四级标题',
    '##### 忽略 H5',
    '###### 忽略 H6',
    '####### 七个井号非标题',
    '#hashtag不是标题',
    '## ###',
    '##   ',
  ].join('\r\n');

  const toc = extractMarkdownToc(md);
  assert.deepEqual(
    toc.map(({ id, level, text, line }) => ({ id, level, text, line })),
    [
      { id: '一级标题', level: 1, text: '一级标题', line: 1 },
      { id: '二级标题', level: 2, text: '二级标题', line: 2 },
      { id: '三级-c-与-转义', level: 3, text: '三级 C# 与 #转义', line: 3 },
      { id: '四级标题', level: 4, text: '四级标题', line: 4 },
    ],
  );
  assert.equal(toc[0].rawLine, '# 一级标题');
  assert.equal(toc[1].rawLine, '  ## 二级标题 ##  ');
});

test('extractMarkdownToc: Setext H1-H2 与非段落结构后接 --- 防误判', () => {
  const md = [
    'Setext **主标题**',
    '===',
    '',
    '多行 Setext',
    '副标题 `code`',
    '---',
    '',
    '---',
    '',
    '普通段落后跟空格水平线',
    '- - -',
    '',
    '- 列表第一行',
    '  列表续行',
    '---',
    '',
    '> 引用第一行',
    '惰性续行',
    '---',
    '',
    '| 列 A | 列 B |',
    '| --- | --- |',
    '| 1 | 2 |',
    '---',
    '',
    '[ref]: https://example.com',
    '---',
    '',
    '- 列表项',
    '## 列表后直出 ATX H2',
  ].join('\n');

  const toc = extractMarkdownToc(md);
  assert.deepEqual(
    toc.map(({ id, level, text }) => ({ id, level, text })),
    [
      { id: 'setext-主标题', level: 1, text: 'Setext 主标题' },
      { id: '多行-setext-副标题-code', level: 2, text: '多行 Setext 副标题 code' },
      { id: '列表后直出-atx-h2', level: 2, text: '列表后直出 ATX H2' },
    ],
  );
});

test('extractMarkdownToc: 非字符串或空串安全返回空数组', () => {
  assert.deepEqual(extractMarkdownToc(''), []);
  assert.deepEqual(extractMarkdownToc(null), []);
  assert.deepEqual(extractMarkdownToc(undefined), []);
  assert.deepEqual(extractMarkdownToc(123), []);
});

// ── 4. extractHeadingText 与 JSX children 结构一致性 ────────────────────────────────
test('extractHeadingText: 纯对象 React children（含嵌套 code/link/custom img/KaTeX）提取一致', () => {
  const CustomImg = () => null;
  const fakeChildren = [
    '调用 ',
    { type: 'code', props: { children: 'foo_bar*x*' } },
    ' 参见 ',
    { type: 'a', props: { children: [{ type: 'strong', props: { children: '架构' } }] } },
    ' ',
    { type: CustomImg, props: { alt: '图示', node: { tagName: 'img' } } },
    ' ',
    {
      type: 'span',
      props: {
        className: 'katex',
        children: [
          {
            type: 'span',
            props: {
              className: 'katex-mathml',
              children: {
                type: 'math',
                props: {
                  children: {
                    type: 'semantics',
                    props: {
                      children: [
                        { type: 'mrow', props: { children: 'O(logN)' } },
                        { type: 'annotation', props: { encoding: 'application/x-tex', children: 'O(\\log N)' } },
                      ],
                    },
                  },
                },
              },
            },
          },
          { type: 'span', props: { className: 'katex-html', children: 'O(logN)' } },
        ],
      },
    },
  ];

  const fromChildren = extractHeadingText(fakeChildren);
  const fromMarkdown = stripInlineMarkdown('调用 `foo_bar*x*` 参见 [**架构**](https://a.com) ![图示](a.png) $O(\\log N)$');
  assert.equal(fromChildren, fromMarkdown);
  assert.equal(slugifyHeading(fromChildren), slugifyHeading(fromMarkdown));
});

// ── 5. relativeOffsetTop ────────────────────────────────────────────────────────────
test('relativeOffsetTop: 沿 offsetParent 累加免疫中间 position:relative 且零回流', () => {
  const scrollContainer = {
    scrollTop: 50,
    clientTop: 2,
    contains(node) { return node === tableWrap || node === katexWrap || node === heading; },
    getBoundingClientRect() { throw new Error('主路径命中时不应触发 getBoundingClientRect'); },
  };
  const tableWrap = { offsetTop: 240, clientTop: 1, scrollTop: 0, offsetParent: scrollContainer };
  const katexWrap = { offsetTop: 36, clientTop: 0, scrollTop: 4, offsetParent: tableWrap };
  const heading = {
    offsetTop: 18,
    offsetParent: katexWrap,
    getBoundingClientRect() { throw new Error('主路径命中时不应触发 getBoundingClientRect'); },
  };

  // 18 + (0 - 4) + 36 + (1 - 0) + 240 = 291
  assert.equal(relativeOffsetTop(heading, scrollContainer), 291);
  assert.equal(relativeOffsetTop(scrollContainer, scrollContainer), 0);
  assert.equal(relativeOffsetTop(null, scrollContainer), 0);
  assert.equal(relativeOffsetTop(heading, null), 0);
});

test('relativeOffsetTop: 脱离 scrollContainer 定位链时优雅回落 getBoundingClientRect 并支持 --ui-zoom', () => {
  const outsideAnchor = { offsetTop: 500, offsetParent: null };
  const makeZoomDoc = (zoomStr) => ({
    documentElement: {},
    defaultView: {
      getComputedStyle: () => ({ getPropertyValue: (k) => (k === '--ui-zoom' ? zoomStr : '') }),
    },
  });

  const container1 = {
    scrollTop: 120,
    clientTop: 2,
    contains: () => false,
    ownerDocument: makeZoomDoc('1'),
    getBoundingClientRect: () => ({ top: 100 }),
  };
  const el1 = {
    offsetTop: 10,
    offsetParent: outsideAnchor,
    getBoundingClientRect: () => ({ top: 350 }),
  };
  assert.equal(relativeOffsetTop(el1, container1), 368);

  const containerZoom = {
    scrollTop: 100,
    clientTop: 0,
    contains: () => false,
    ownerDocument: makeZoomDoc('1.25'),
    getBoundingClientRect: () => ({ top: 80 }),
  };
  const elZoom = {
    offsetTop: 0,
    offsetParent: outsideAnchor,
    getBoundingClientRect: () => ({ top: 330 }),
  };
  assert.equal(relativeOffsetTop(elZoom, containerZoom), 300);

  const a = { offsetTop: 10, getBoundingClientRect: () => ({ top: 260 }) };
  const b = { offsetTop: 20, offsetParent: a };
  a.offsetParent = b;
  const containerCycle = {
    scrollTop: 40,
    clientTop: 0,
    getBoundingClientRect: () => ({ top: 60 }),
  };
  assert.equal(relativeOffsetTop(a, containerCycle), 240);
});

// ── 6. findActiveTocId O(log N) 二分查找边界（含 BUG-PKG3-04 ±Infinity） ─────────────
test('findActiveTocId & BUG-PKG3-04: 空表、单元素、±Infinity、NaN、临界点、同坐标与大规模一致性', () => {
  assert.equal(findActiveTocId([], 0), null);
  assert.equal(findActiveTocId([], -Infinity), null);
  assert.equal(findActiveTocId([], Infinity), null);
  assert.equal(findActiveTocId(null, 100), null);

  assert.equal(findActiveTocId([{ id: 'only', top: 100 }], -Infinity), 'only');
  assert.equal(findActiveTocId([{ id: 'only', top: 100 }], Infinity), 'only');
  assert.equal(findActiveTocId([{ id: 'only', top: 100 }], -50), 'only');
  assert.equal(findActiveTocId([{ id: 'only', top: 100 }], 0), 'only');
  assert.equal(findActiveTocId([{ id: 'only', top: 100 }], 500), 'only');

  // BUG-PKG3-04 精确复现用例：-Infinity 返回首项，+Infinity 返回末项，仅 NaN/非数字回落 0
  const infOffsets = [
    { id: 'h1', top: 0 },
    { id: 'h2', top: 10 },
    { id: 'h3', top: 100 },
  ];
  assert.equal(findActiveTocId(infOffsets, -Infinity), 'h1');
  assert.equal(findActiveTocId(infOffsets, Infinity), 'h3');
  assert.equal(findActiveTocId(infOffsets, Number.NaN), 'h2');
  assert.equal(findActiveTocId(infOffsets, undefined), 'h2');
  assert.equal(findActiveTocId(infOffsets, 'bad'), 'h2');

  const offsets = [
    { id: 'h1', top: 40 },
    { id: 'h2', top: 200 },
    { id: 'h3', top: 200 },
    { id: 'h4', top: 520 },
  ];

  assert.equal(findActiveTocId(offsets, -30), 'h1');
  assert.equal(findActiveTocId(offsets, 0), 'h1');
  assert.equal(findActiveTocId(offsets, 175), 'h1');
  assert.equal(findActiveTocId(offsets, 176), 'h3');
  assert.equal(findActiveTocId(offsets, 495), 'h3');
  assert.equal(findActiveTocId(offsets, 496), 'h4');
  assert.equal(findActiveTocId(offsets, 9999), 'h4');

  assert.equal(findActiveTocId(offsets, 200, 0), 'h3');
  assert.equal(findActiveTocId(offsets, 199, 0), 'h1');
  assert.equal(findActiveTocId(offsets, 472, 48), 'h4');

  const big = Array.from({ length: 10000 }, (_, idx) => ({ id: `sec-${idx}`, top: idx * 37 }));
  for (let probe = -100; probe <= 375000; probe += 713) {
    const got = findActiveTocId(big, probe, 24);
    const threshold = probe + 24;
    let expectId = big[0].id;
    for (let j = 0; j < big.length; j += 1) {
      if (big[j].top <= threshold) expectId = big[j].id;
      else break;
    }
    assert.equal(got, expectId, `大规模二分结果应与线性扫描一致 (scrollTop=${probe})`);
  }
});

// ── 7. createRehypeTocPlugin 无状态幂等直测 ─────────────────────────────────────────
test('createRehypeTocPlugin: 单一插件实例跨多次调用无可变状态漂移', () => {
  const plugin = createRehypeTocPlugin('doc');
  const transformer = plugin();
  const makeTree = () => ({
    type: 'root',
    children: [
      { type: 'element', tagName: 'h1', properties: {}, children: [{ type: 'text', value: '概述' }] },
      {
        type: 'element',
        tagName: 'blockquote',
        properties: {},
        children: [{ type: 'element', tagName: 'h2', properties: {}, children: [{ type: 'text', value: '细节' }] }],
      },
      { type: 'element', tagName: 'h2', properties: {}, children: [{ type: 'text', value: '细节' }] },
      { type: 'element', tagName: 'h2', properties: {}, children: [{ type: 'text', value: '细节' }] },
    ],
  });

  for (let round = 0; round < 5; round += 1) {
    const tree = makeTree();
    transformer(tree);
    assert.equal(tree.children[0].properties.id, 'doc-概述');
    assert.equal(tree.children[0].properties['data-toc-id'], '概述');
    assert.equal(tree.children[1].children[0].properties.id, undefined);
    assert.equal(tree.children[2].properties.id, 'doc-细节');
    assert.equal(tree.children[2].properties['data-toc-id'], '细节');
    assert.equal(tree.children[3].properties.id, 'doc-细节-2');
    assert.equal(tree.children[3].properties['data-toc-id'], '细节-2');
  }
});

// ── 8. 极简纯 JS DOM 替身：供真实 React 19 createRoot + flushSync 重渲染验证 ─────────
function createMiniDom() {
  const noop = () => {};
  const EVENT_LIST = () => ({ addEventListener: noop, removeEventListener: noop });
  function linkSiblings(parent) {
    const kids = parent.childNodes;
    for (let i = 0; i < kids.length; i += 1) {
      kids[i].previousSibling = i > 0 ? kids[i - 1] : null;
      kids[i].nextSibling = i + 1 < kids.length ? kids[i + 1] : null;
    }
    parent.firstChild = kids[0] || null;
    parent.lastChild = kids[kids.length - 1] || null;
  }
  function makeNode(nodeType, nodeName, doc) {
    const attrs = new Map();
    const node = {
      nodeType,
      nodeName,
      tagName: nodeType === 1 ? nodeName : undefined,
      ownerDocument: doc,
      parentNode: null,
      childNodes: [],
      firstChild: null,
      lastChild: null,
      previousSibling: null,
      nextSibling: null,
      style: {},
      className: '',
      _attrs: attrs,
      ...EVENT_LIST(),
      setAttribute(k, v) {
        const key = String(k).toLowerCase();
        attrs.set(key, String(v));
        if (key === 'id') this.id = String(v);
        if (key === 'class') this.className = String(v);
      },
      removeAttribute(k) {
        const key = String(k).toLowerCase();
        attrs.delete(key);
        if (key === 'id') this.id = '';
      },
      getAttribute(k) {
        const key = String(k).toLowerCase();
        return attrs.has(key) ? attrs.get(key) : null;
      },
      appendChild(child) {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = this;
        this.childNodes.push(child);
        linkSiblings(this);
        return child;
      },
      insertBefore(child, ref) {
        if (!ref) return this.appendChild(child);
        if (child.parentNode) child.parentNode.removeChild(child);
        const idx = this.childNodes.indexOf(ref);
        child.parentNode = this;
        if (idx >= 0) this.childNodes.splice(idx, 0, child);
        else this.childNodes.push(child);
        linkSiblings(this);
        return child;
      },
      removeChild(child) {
        const idx = this.childNodes.indexOf(child);
        if (idx >= 0) {
          this.childNodes.splice(idx, 1);
          child.parentNode = null;
          child.previousSibling = null;
          child.nextSibling = null;
          linkSiblings(this);
        }
        return child;
      },
    };
    Object.defineProperty(node, 'textContent', {
      get() {
        if (nodeType === 3 || nodeType === 8) return this.nodeValue || '';
        return this.childNodes.map((c) => c.textContent).join('');
      },
      set(v) {
        if (nodeType === 3 || nodeType === 8) {
          this.nodeValue = String(v ?? '');
          return;
        }
        this.childNodes = [];
        linkSiblings(this);
        if (v !== '' && v != null) {
          const t = doc.createTextNode(String(v));
          this.appendChild(t);
        }
      },
    });
    return node;
  }

  const doc = {
    nodeType: 9,
    nodeName: '#document',
    ...EVENT_LIST(),
    createElement(tag) { return makeNode(1, String(tag).toUpperCase(), doc); },
    createElementNS(_ns, tag) { return makeNode(1, String(tag).toUpperCase(), doc); },
    createTextNode(text) {
      const n = makeNode(3, '#text', doc);
      n.nodeValue = String(text ?? '');
      return n;
    },
    createComment(text) {
      const n = makeNode(8, '#comment', doc);
      n.nodeValue = String(text ?? '');
      return n;
    },
    getElementsByTagName() { return []; },
    querySelectorAll() { return []; },
    querySelector() { return null; },
  };
  const win = {
    document: doc,
    HTMLIFrameElement: function HTMLIFrameElement() {},
    HTMLElement: function HTMLElement() {},
    Node: function Node() {},
    addEventListener: noop,
    removeEventListener: noop,
  };
  doc.defaultView = win;
  doc.documentElement = doc.createElement('html');
  doc.head = doc.createElement('head');
  doc.body = doc.createElement('body');
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);

  function collectTocHeadings(rootNode, out = []) {
    if (!rootNode) return out;
    if (rootNode.nodeType === 1 && /^H[1-6]$/.test(rootNode.tagName)) {
      const tocId = rootNode.getAttribute('data-toc-id');
      if (tocId != null) {
        out.push({
          level: Number(rootNode.tagName[1]),
          domId: rootNode.getAttribute('id'),
          tocId,
        });
      }
    }
    for (const c of rootNode.childNodes || []) collectTocHeadings(c, out);
    return out;
  }

  return { doc, win, collectTocHeadings };
}

// ── 9. 真 MarkdownRenderer 组件渲染：向后兼容 0 字节 + 100% 一致 + StrictMode + React 19 createRoot 重渲染 ──
async function loadMarkdownRenderer() {
  let esbuild;
  try {
    esbuild = requireCjs(join(clientDir, 'node_modules/esbuild'));
    requireCjs(join(clientDir, 'node_modules/react-dom/server'));
  } catch {
    return null;
  }
  const work = mkdtempSync(join(tmpdir(), 'cgui-r303-toc-'));
  const entry = join(work, 'entry.jsx');
  const src = (p) => JSON.stringify(join(clientDir, 'src', p));
  writeFileSync(entry, [
    "import React from 'react';",
    "import { renderToStaticMarkup } from 'react-dom/server';",
    "import { flushSync } from 'react-dom';",
    "import { createRoot } from 'react-dom/client';",
    `import { MarkdownRenderer } from ${src('components/MarkdownRenderer.jsx')};`,
    'export const renderMd = (props) => renderToStaticMarkup(React.createElement(MarkdownRenderer, props));',
    'export const renderMdStrict = (props) => renderToStaticMarkup(React.createElement(React.StrictMode, null, React.createElement(MarkdownRenderer, props)));',
    'export function mountAndRerender(container, propsSequence, onEachRender) {',
    '  const root = createRoot(container);',
    '  try {',
    '    for (let i = 0; i < propsSequence.length; i += 1) {',
    '      flushSync(() => { root.render(React.createElement(MarkdownRenderer, propsSequence[i])); });',
    '      if (onEachRender) onEachRender(i, propsSequence[i]);',
    '    }',
    '  } finally {',
    '    flushSync(() => { root.unmount(); });',
    '  }',
    '}',
  ].join('\n'));
  const rawPlugin = {
    name: 'r303-raw',
    setup(build) {
      build.onResolve({ filter: /\?raw$/ }, (a) => ({ path: join(a.resolveDir, a.path.replace(/\?raw$/, '')), namespace: 'r303-raw' }));
      build.onLoad({ filter: /.*/, namespace: 'r303-raw' }, (a) => ({ contents: readFileSync(a.path, 'utf8'), loader: 'text' }));
    },
  };
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    outfile: join(work, 'bundle.cjs'),
    jsx: 'automatic',
    nodePaths: [join(clientDir, 'node_modules')],
    plugins: [rawPlugin],
    logLevel: 'silent',
    loader: { '.js': 'jsx', '.css': 'empty', '.woff': 'empty', '.woff2': 'empty', '.ttf': 'empty', '.svg': 'empty', '.png': 'empty', '.md': 'text' },
  });
  const mod = requireCjs(join(work, 'bundle.cjs'));
  return { ...mod, cleanup: () => rmSync(work, { recursive: true, force: true }) };
}

await testAsync('MarkdownRenderer: 默认 0 字节变化 + 全场景 100% 一致（含 $$/HTML/未定义引用）+ StrictMode 幂等', async () => {
  const renderer = await loadMarkdownRenderer();
  if (!renderer) {
    console.log('! 跳过 MarkdownRenderer 真渲染断言：未找到 client/node_modules/esbuild 或 react-dom');
    return;
  }
  try {
    const complexDoc = [
      '# 1. 架构总览 & 设计',
      '',
      'Setext 一级标题',
      '===',
      '',
      'Setext 二级 `code_a*b*` 标题',
      '---',
      '',
      '$$',
      '# 块级数学内注释',
      'a + b',
      '===',
      'c + d',
      '---',
      '$$',
      '',
      '<div>',
      '# HTML div 内注释',
      '</div>',
      '# 紧跟 div 无空行',
      '',
      '<pre>',
      '# HTML pre 内注释',
      '</pre>',
      '# 紧跟 pre 之后可见标题',
      '',
      '## 比较 matrix[0][1] 性能与 [WIP][RFC] 提案',
      '',
      '## 调用 [`markdownToc.js`](/path/to/file) 与 [已定义][ref1] 与 ![图标](./logo.png)',
      '',
      '[ref1]: https://example.com/ref1',
      '[0]: https://example.com/zero',
      '',
      '### **加粗** *斜体* ~~删除~~ `get_user_name` 与 get_user_name_by_id',
      '',
      '#### 复杂度 $O(\\log N)$ &amp; \\*转义\\* 与 C# 尾标 ###',
      '',
      '##### 被忽略的五级标题',
      '###### 被忽略的六级标题',
      '',
      '> ## 重复章节',
      '',
      '- ## 重复章节',
      '',
      '## 重复章节',
      '## 重复章节',
      '## 重复章节-2',
      '## 重复章节',
      '',
      '```python',
      '# 围栏内注释不应出现在 TOC',
      '## 围栏内二级注释',
      '```',
      '',
      '~~~bash',
      '# 波浪线围栏注释',
      '~~~',
      '',
      '## <span>保留字面标签</span> 与 <https://example.com>',
      '',
      '# [Foo][Note]',
      '',
      '[Note]: this is plain text not a link',
      '',
      '[Note]: multi word heading',
      '---',
      '',
      '## 合法引用 [A][ok1] [B][ok2] [C][ok3] 非法引用 [D][bad1] [E][bad2]',
      '',
      '[ok1]: https://a.com "my title"',
      '[ok2]: <https://a.com/x y> (paren title)',
      '[ok3]:',
      '  https://a.com/next',
      '[bad1]: https://a.com extra text',
      '[bad2]: https://a.com/unbalanced(paren',
      '',
      '<span>',
      '# in span type7',
      '</span>',
      '',
      '# after span type7',
      '',
      '<custom-el data-x="1">',
      '# in custom type7',
      '</custom-el>',
      '',
      '# after custom type7',
      '',
      '普通段落',
      '<span>',
      '# heading after para span',
      '',
      '<span>inline</span> text',
      '---',
      '',
      '<https://example.com>',
      '# after autolink',
    ].join('\n');

    // 1. 向后兼容红线：headingIdPrefix 未传 / '' / '   ' 三者逐字节一致且无任何 id / data-toc-id
    const htmlDefault = renderer.renderMd({ content: complexDoc });
    const htmlEmpty = renderer.renderMd({ content: complexDoc, headingIdPrefix: '' });
    const htmlSpaces = renderer.renderMd({ content: complexDoc, headingIdPrefix: '   ' });
    assert.equal(htmlEmpty, htmlDefault, '空字符串 headingIdPrefix 应与未传逐字节一致');
    assert.equal(htmlSpaces, htmlDefault, '纯空白 headingIdPrefix 应与未传逐字节一致');
    assert.ok(!htmlDefault.includes('data-toc-id='), '默认渲染不得包含 data-toc-id 属性');
    assert.ok(!/<h[1-6][^>]*\sid="/.test(htmlDefault), '默认渲染不得给标题挂载 id 属性');

    // 2. 开启 headingIdPrefix：从真渲染 HTML 提取所有带 data-toc-id 的标题，与 extractMarkdownToc 逐项一一比对
    const prefix = 'art-doc';
    const htmlPrefixed = renderer.renderMd({ content: complexDoc, headingIdPrefix: prefix });
    const toc = extractMarkdownToc(complexDoc);
    assert.ok(toc.length >= 12, `预期至少提取 12 个标题，实际 ${toc.length}`);

    const renderedHeadings = [
      ...htmlPrefixed.matchAll(/<(h[1-6])\s+id="([^"]+)"\s+data-toc-id="([^"]+)"/g),
    ].map((m) => ({
      level: Number(m[1][1]),
      domId: m[2],
      tocId: m[3],
    }));

    assert.deepEqual(
      renderedHeadings,
      toc.map((item) => ({
        level: item.level,
        domId: `${prefix}-${item.id}`,
        tocId: item.id,
      })),
      'MarkdownRenderer 挂载的 h1-h4 id / data-toc-id 必须与 extractMarkdownToc 100% 逐项一一对应',
    );

    // 3. 确认 H5/H6 及 blockquote/li 内标题均未挂锚点
    assert.ok(!/<h[56][^>]*(?:id=|data-toc-id=)/.test(htmlPrefixed), 'H5/H6 不得挂 id 或 data-toc-id');
    const quoteMatch = htmlPrefixed.match(/<blockquote[\s\S]*?<\/blockquote>/);
    assert.ok(quoteMatch && !quoteMatch[0].includes('data-toc-id='), 'blockquote 内标题不得挂锚点');
    const liMatch = htmlPrefixed.match(/<li[\s\S]*?<\/li>/);
    assert.ok(liMatch && !liMatch[0].includes('data-toc-id='), 'li 内标题不得挂锚点');

    // 4. React.StrictMode 渲染逐字节一致
    const htmlStrict = renderer.renderMdStrict({ content: complexDoc, headingIdPrefix: prefix });
    assert.equal(htmlStrict, htmlPrefixed, 'React.StrictMode 渲染结果必须与普通渲染逐字节一致');
  } finally {
    renderer.cleanup();
  }
});

await testAsync('BUG-PKG3-02: React 19 createRoot 多次重渲染（含 headingIdPrefix="doc" -> " doc " 及 props 变更）零 slug 漂移', async () => {
  const renderer = await loadMarkdownRenderer();
  if (!renderer) {
    console.log('! 跳过 React 19 createRoot 重渲染测试：未找到 client/node_modules/esbuild 或 react-dom');
    return;
  }
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const { doc, win, collectTocHeadings } = createMiniDom();
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  globalThis.document = doc;
  globalThis.window = win;

  try {
    const md = '# 概述\n\n## 细节\n\n## 细节\n';
    const want = [
      { level: 1, domId: 'doc-概述', tocId: '概述' },
      { level: 2, domId: 'doc-细节', tocId: '细节' },
      { level: 2, domId: 'doc-细节-2', tocId: '细节-2' },
    ];

    // 同一个 createRoot 实例连续 5 轮不同 props 重渲染（含 headingIdPrefix="doc" -> " doc " 精确复现 R1）
    renderer.mountAndRerender(
      container,
      [
        { content: md, headingIdPrefix: 'doc' },
        { content: md, headingIdPrefix: ' doc ' },
        { content: md, headingIdPrefix: 'doc', basePath: '/tmp/v1' },
        { content: md, headingIdPrefix: '  doc  ', basePath: '/tmp/v2', dockKeyPrefix: 'd2' },
        { content: md, headingIdPrefix: 'doc', basePath: '/tmp/v2', isStreaming: true },
      ],
      (stepIdx) => {
        assert.deepEqual(
          collectTocHeadings(container),
          want,
          `第 ${stepIdx + 1} 轮重渲染后 slug 必须保持 ["概述", "细节", "细节-2"]，绝不漂移`,
        );
      },
    );
  } finally {
    globalThis.document = prevDocument;
    globalThis.window = prevWindow;
    renderer.cleanup();
  }
});

test('BUG-PKG3-03-R2: CommonMark §4.7 destination/title 严格校验，纯文本 [Note]: ... 不误入 refLabels 且不丢 Setext', () => {
  const md = [
    '# [Foo][Note]',
    '',
    '[Note]: this is plain text not a link',
    '',
    '[Note]: multi word heading',
    '---',
    '',
    '## [A][ok1] [B][ok2] [C][ok3] [D][bad1] [E][bad2] [F][bad3]',
    '',
    '[ok1]: https://a.com "my title"',
    "[ok2]: <https://a.com/x y> 'single title'",
    '[ok3]:',
    '  https://a.com/next (paren title)',
    '[bad1]: https://a.com extra text',
    '[bad2]: https://a.com/unbalanced(paren',
    '[bad3]:',
    '  not a single url',
  ].join('\n');

  const toc = extractMarkdownToc(md);
  assert.deepEqual(
    toc.map(({ id, level, text }) => ({ id, level, text })),
    [
      { id: 'foo-note', level: 1, text: '[Foo][Note]' },
      { id: 'note-multi-word-heading', level: 2, text: '[Note]: multi word heading' },
      { id: 'a-b-c-d-bad1-e-bad2-f-bad3', level: 2, text: 'A B C [D][bad1] [E][bad2] [F][bad3]' },
    ],
  );
});

test('BUG-PKG3-05-R2: CommonMark §4.6 HTML Type 7 仅在非段落上下文跳过，不中断普通段落且不误伤自动链接', () => {
  const md = [
    '<span>',
    '# in span',
    '</span>',
    '',
    '# after span',
    '',
    '<custom-el data-x="1" disabled>',
    '## in custom',
    '</custom-el>',
    '',
    '## after custom',
    '',
    '普通段落',
    '<span>',
    '# heading after para span',
    '',
    '<span>inline</span> text',
    '---',
    '',
    '<https://example.com>',
    '# after autolink',
  ].join('\n');

  const toc = extractMarkdownToc(md);
  assert.deepEqual(
    toc.map(({ id, level, text }) => ({ id, level, text })),
    [
      { id: 'after-span', level: 1, text: 'after span' },
      { id: 'after-custom', level: 2, text: 'after custom' },
      { id: 'heading-after-para-span', level: 1, text: 'heading after para span' },
      { id: 'span-inline-span-text', level: 2, text: '<span>inline</span> text' },
      { id: 'after-autolink', level: 1, text: 'after autolink' },
    ],
  );
});

console.log(`PASS check-r303-markdown-toc (${passed} cases)`);
process.exit(0);
