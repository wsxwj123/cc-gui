#!/usr/bin/env node
// r303 PKG-3 单测：Markdown 目录提取、稳定去重 slug、offsetParent 累加偏移、O(log N) 二分 ScrollSpy，
// 以及 MarkdownRenderer 真实组件（esbuild + react-dom/server）锚点挂点与零回归一致验证。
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

// ── 2. stripInlineMarkdown ──────────────────────────────────────────────────────────
test('stripInlineMarkdown: 剥离加粗/斜体/删除线/代码/链接/图片/数学/转义/实体并保护词中下划线', () => {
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
  assert.equal(
    stripInlineMarkdown('Ref [架构][arch] and ![图标][ic] and <https://a.com> and <hi@a.com>'),
    'Ref 架构 and 图标 and https://a.com and hi@a.com',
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

// ── 3. extractMarkdownToc：围栏代码块屏蔽、ATX H1-H4、Setext H1-H2、防误判 ─────────
test('extractMarkdownToc: 完整跳过反引号与波浪线围栏代码块、缩进代码块与多行注释', () => {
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

  // 场景 A：scrollContainer.contains(outsideAnchor) === false，zoom = 1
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
  // (350 - 100) / 1 + 120 - 2 = 368
  assert.equal(relativeOffsetTop(el1, container1), 368);

  // 场景 B：zoom = 1.25（视觉差 250px => 布局差 200px）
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
  // (330 - 80) / 1.25 + 100 = 300
  assert.equal(relativeOffsetTop(elZoom, containerZoom), 300);

  // 场景 C：无 contains 方法且链条走到底未到达 scrollContainer，以及防循环引用守卫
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

// ── 6. findActiveTocId O(log N) 二分查找边界 ────────────────────────────────────────
test('findActiveTocId: 空表、单元素、临界点、overscroll、同坐标与大规模一致性', () => {
  assert.equal(findActiveTocId([], 0), null);
  assert.equal(findActiveTocId(null, 100), null);

  assert.equal(findActiveTocId([{ id: 'only', top: 100 }], -50), 'only');
  assert.equal(findActiveTocId([{ id: 'only', top: 100 }], 0), 'only');
  assert.equal(findActiveTocId([{ id: 'only', top: 100 }], 500), 'only');

  const offsets = [
    { id: 'h1', top: 40 },
    { id: 'h2', top: 200 },
    { id: 'h3', top: 200 }, // 重复 top 坐标
    { id: 'h4', top: 520 },
  ];

  // 默认 activationOffset = 24
  assert.equal(findActiveTocId(offsets, -30), 'h1');  // 橡皮筋负滚
  assert.equal(findActiveTocId(offsets, 0), 'h1');    // threshold 24 < 40 -> 首项
  assert.equal(findActiveTocId(offsets, 175), 'h1');  // threshold 199 < 200 -> 留 h1
  assert.equal(findActiveTocId(offsets, 176), 'h3');  // threshold 200 === 200 -> 同坐标最后一项 h3
  assert.equal(findActiveTocId(offsets, 495), 'h3');  // threshold 519 < 520 -> 留 h3
  assert.equal(findActiveTocId(offsets, 496), 'h4');  // threshold 520 === 520 -> 切 h4
  assert.equal(findActiveTocId(offsets, 9999), 'h4'); // 滚到底部

  // 自定义 activationOffset
  assert.equal(findActiveTocId(offsets, 200, 0), 'h3');
  assert.equal(findActiveTocId(offsets, 199, 0), 'h1');
  assert.equal(findActiveTocId(offsets, 472, 48), 'h4');

  // 大规模随机探测对比线性扫描（10,000 项）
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

// ── 7. 真 MarkdownRenderer 组件渲染：向后兼容 0 字节 + 100% 逐项 slug 一致 + StrictMode ──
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
    `import { MarkdownRenderer } from ${src('components/MarkdownRenderer.jsx')};`,
    'export const renderMd = (props) => renderToStaticMarkup(React.createElement(MarkdownRenderer, props));',
    'export const renderMdStrict = (props) => renderToStaticMarkup(React.createElement(React.StrictMode, null, React.createElement(MarkdownRenderer, props)));',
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

await testAsync('MarkdownRenderer: 默认无前缀 0 字节变化 + 有前缀 100% 逐项与 extractMarkdownToc 一致 + StrictMode 幂等', async () => {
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
      '## 调用 [`markdownToc.js`](/path/to/file) 与 ![图标](./logo.png)',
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
    assert.ok(toc.length >= 10, `预期至少提取 10 个标题，实际 ${toc.length}`);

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

    // 4. React.StrictMode 渲染逐字节一致（防双调重复递增 slug 后缀）
    const htmlStrict = renderer.renderMdStrict({ content: complexDoc, headingIdPrefix: prefix });
    assert.equal(htmlStrict, htmlPrefixed, 'React.StrictMode 渲染结果必须与普通渲染逐字节一致');
  } finally {
    renderer.cleanup();
  }
});

console.log(`PASS check-r303-markdown-toc (${passed} cases)`);
process.exit(0);
