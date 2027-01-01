import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  applyChatContentWidth,
  applyScopedChatContentWidth,
  CSS_VAR_SINGLE_PANE_CONTENT_MAX,
  CSS_VAR_PANE_SCOPED_CONTENT_MAX,
  clampChatContentWidth,
} from '../../../client/src/utils/chatWidth.js';
import {
  SHORTCUT_GROUPS,
  buildShortcutGroups,
  filterShortcutGroups,
} from '../../../client/src/utils/shortcutCatalog.js';
import { makeMarkdownBlockId } from '../../../client/src/utils/markdownBlockSnippet.js';
import {
  linkWorkGroupTurnAliases,
  setWorkGroupExpanded,
  getWorkGroupExpanded,
  settleLiveWorkGroupBucket,
  setLiveWorkGroupExpanded,
  getLiveWorkGroupExpanded,
} from '../../../client/src/utils/streamStatus.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '../../..');

function createStyleHost() {
  const calls = [];
  const removed = [];
  const values = new Map();
  return {
    calls,
    removed,
    style: {
      setProperty(name, value, priority = '') {
        calls.push({ name, value, priority });
        values.set(name, { value, priority });
      },
      removeProperty(name) {
        removed.push(name);
        values.delete(name);
      },
      getPropertyValue(name) {
        return values.get(name)?.value ?? '';
      },
      getPropertyPriority(name) {
        return values.get(name)?.priority ?? '';
      },
    },
  };
}

function flattenShortcutItems(groups) {
  return groups.flatMap((group) => group.items ?? group.shortcuts ?? []);
}

function shortcutItemSearchText(item) {
  return [item.label, item.title, item.name, item.action, item.description, item.id]
    .filter((v) => typeof v === 'string')
    .join(' ');
}

function extractFunctionSource(source, signaturePrefix) {
  const start = source.indexOf(signaturePrefix);
  assert.notEqual(start, -1, `未找到导出函数定义: ${signaturePrefix}`);
  const openBrace = source.indexOf('{', start);
  assert.notEqual(openBrace, -1, `函数缺少起始花括号: ${signaturePrefix}`);

  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;

  for (let i = openBrace; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];

    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inSingle) {
      if (ch === '\\') escaped = true;
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inTemplate) {
      if (ch === '\\') escaped = true;
      else if (ch === '`') inTemplate = false;
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === '`') {
      inTemplate = true;
      continue;
    }
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(start, i + 1);
      }
    }
  }
  assert.fail(`未找到与 ${signaturePrefix} 匹配的闭合花括号`);
}

function loadSplitStableStreamBlocks() {
  const jsxPath = path.join(PROJECT_ROOT, 'client/src/components/MarkdownRenderer.jsx');
  const source = fs.readFileSync(jsxPath, 'utf8');
  const exportedFn = extractFunctionSource(source, 'export function splitStableStreamBlocks(text)');
  const pureFn = exportedFn.replace(/^export\s+/, '');
  return new Function(`${pureFn}\nreturn splitStableStreamBlocks;`)();
}

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function extractMatchingBlock(css, openBraceIndex) {
  let depth = 0;
  for (let i = openBraceIndex; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(openBraceIndex + 1, i);
    }
  }
  return '';
}

function collectCssDeclarations(cssFragment, selectorPredicate) {
  const clean = stripCssComments(cssFragment);
  const declarations = [];
  let cursor = 0;
  while (cursor < clean.length) {
    const open = clean.indexOf('{', cursor);
    if (open === -1) break;
    const selector = clean.slice(cursor, open).trim();
    const body = extractMatchingBlock(clean, open);
    const close = open + body.length + 1;

    if (selector.startsWith('@')) {
      cursor = close + 1;
      continue;
    }
    const selectorList = selector.split(',').map((s) => s.trim().replace(/\s+/g, ' '));
    if (selectorList.some(selectorPredicate)) {
      for (const rawDecl of body.split(';')) {
        const colon = rawDecl.indexOf(':');
        if (colon === -1) continue;
        const prop = rawDecl.slice(0, colon).trim().toLowerCase();
        const val = rawDecl.slice(colon + 1).trim();
        if (prop) declarations.push({ prop, val, selector: selectorList.join(', ') });
      }
    }
    cursor = close + 1;
  }
  return declarations;
}

function getLastDeclaration(decls, propName) {
  const target = propName.toLowerCase();
  for (let i = decls.length - 1; i >= 0; i -= 1) {
    if (decls[i].prop === target) return decls[i].val;
  }
  return null;
}

function extractContainerBlock(css, headerSubstring) {
  const clean = stripCssComments(css);
  const idx = clean.indexOf(headerSubstring);
  assert.notEqual(idx, -1, `未找到 CSS 规则块: ${headerSubstring}`);
  const open = clean.indexOf('{', idx);
  assert.notEqual(open, -1, `CSS 规则块缺少花括号: ${headerSubstring}`);
  return extractMatchingBlock(clean, open);
}

// ---------------------------------------------------------------------------
// 1. chatWidth.js (B04)
// ---------------------------------------------------------------------------

test('B04-1: applyChatContentWidth / applyScopedChatContentWidth 默认空 priority 向后兼容', () => {
  const singleHost = createStyleHost();
  const scopedHost = createStyleHost();
  const expected = clampChatContentWidth(860);

  assert.equal(typeof expected, 'number');
  assert.equal(Number.isFinite(expected), true);

  const singleResult = applyChatContentWidth(860, singleHost);
  const scopedResult = applyScopedChatContentWidth(scopedHost, 860);

  assert.equal(singleResult, expected);
  assert.equal(scopedResult, expected);
  assert.deepEqual(singleHost.calls, [
    { name: CSS_VAR_SINGLE_PANE_CONTENT_MAX, value: `${expected}px`, priority: '' },
  ]);
  assert.deepEqual(scopedHost.calls, [
    { name: CSS_VAR_PANE_SCOPED_CONTENT_MAX, value: `${expected}px`, priority: '' },
  ]);
});

test('B04-2: applyChatContentWidth / applyScopedChatContentWidth 支持 important 优先级覆盖皮肤', () => {
  const singleHost = createStyleHost();
  const scopedHost = createStyleHost();
  const expected = clampChatContentWidth(920);

  const singleResult = applyChatContentWidth(920, singleHost, 'important');
  const scopedResult = applyScopedChatContentWidth(scopedHost, 920, 'important');

  assert.equal(singleResult, expected);
  assert.equal(scopedResult, expected);
  assert.equal(singleHost.style.getPropertyValue(CSS_VAR_SINGLE_PANE_CONTENT_MAX), `${expected}px`);
  assert.equal(singleHost.style.getPropertyPriority(CSS_VAR_SINGLE_PANE_CONTENT_MAX), 'important');
  assert.equal(scopedHost.style.getPropertyValue(CSS_VAR_PANE_SCOPED_CONTENT_MAX), `${expected}px`);
  assert.equal(scopedHost.style.getPropertyPriority(CSS_VAR_PANE_SCOPED_CONTENT_MAX), 'important');
});

test('B04-3: applyChatContentWidth / applyScopedChatContentWidth 非法输入返回 null 且不污染样式', () => {
  const host = createStyleHost();

  assert.equal(applyChatContentWidth(NaN, host, 'important'), null);
  assert.equal(applyChatContentWidth('invalid-px', host, 'important'), null);
  assert.equal(applyChatContentWidth(Infinity, host, 'important'), null);
  assert.equal(applyScopedChatContentWidth(host, NaN, 'important'), null);
  assert.equal(applyScopedChatContentWidth(host, null, 'important'), null);
  assert.equal(applyScopedChatContentWidth(null, 800, 'important'), null);
  assert.equal(host.calls.length, 0);
});

// ---------------------------------------------------------------------------
// 2. shortcutCatalog.js (B09)
// ---------------------------------------------------------------------------

test('B09-1: SHORTCUT_GROUPS 与空查询返回全量条目', () => {
  assert.equal(Array.isArray(SHORTCUT_GROUPS), true);
  assert.equal(SHORTCUT_GROUPS.length > 0, true);

  const macGroups = buildShortcutGroups({ isMac: true, screenshotAccelerator: 'CommandOrControl+Shift+S' });
  const totalCount = flattenShortcutItems(macGroups).length;
  assert.equal(totalCount > 0, true);

  assert.equal(flattenShortcutItems(filterShortcutGroups(macGroups, '')).length, totalCount);
  assert.equal(flattenShortcutItems(filterShortcutGroups(macGroups, '   ')).length, totalCount);
});

test('B09-2: 符号键与组合写法（cmd + / , cmd + , , cmd + \\ , ⌘ /）命中对应条目', () => {
  const macGroups = buildShortcutGroups({ isMac: true, screenshotAccelerator: 'CommandOrControl+Shift+S' });

  const cases = [
    { query: 'cmd + /', expectedKeyword: '快捷键' },
    { query: '⌘ /', expectedKeyword: '快捷键' },
    { query: 'cmd + ,', expectedKeyword: '设置' },
    { query: 'cmd + \\', expectedKeyword: '分屏' },
  ];

  for (const { query, expectedKeyword } of cases) {
    const items = flattenShortcutItems(filterShortcutGroups(macGroups, query));
    assert.equal(items.length >= 1, true, `查询 "${query}" 应至少命中 1 项`);
    assert.equal(
      items.some((item) => shortcutItemSearchText(item).includes(expectedKeyword)),
      true,
      `查询 "${query}" 应命中包含 "${expectedKeyword}" 的条目`,
    );
  }
});

test('B09-3: Cmd/Ctrl + K 大小写不敏感、动作名检索及不存在词空态回归', () => {
  const macGroups = buildShortcutGroups({ isMac: true, screenshotAccelerator: 'CommandOrControl+Shift+S' });
  const winGroups = buildShortcutGroups({ isMac: false, screenshotAccelerator: 'CommandOrControl+Shift+S' });

  for (const [label, groups, query] of [
    ['mac Cmd/Ctrl + K', macGroups, 'Cmd/Ctrl + K'],
    ['mac CMD+K', macGroups, 'CMD+K'],
    ['win ctrl+k', winGroups, 'ctrl+k'],
  ]) {
    const items = flattenShortcutItems(filterShortcutGroups(groups, query));
    assert.equal(items.length >= 1, true, `${label} 应至少命中 1 项`);
    assert.equal(
      items.some((item) => shortcutItemSearchText(item).includes('搜索')),
      true,
      `${label} 应命中侧栏搜索条目`,
    );
  }

  const actionHits = flattenShortcutItems(filterShortcutGroups(macGroups, '分屏'));
  assert.equal(actionHits.length >= 1, true);
  assert.equal(actionHits.some((item) => shortcutItemSearchText(item).includes('分屏')), true);

  assert.deepEqual(filterShortcutGroups(macGroups, '__r393_no_such_shortcut_999__'), []);
});

// ---------------------------------------------------------------------------
// 3. markdownBlockSnippet.js (B02)
// ---------------------------------------------------------------------------

test('B02-1: makeMarkdownBlockId 在 baseOffset 缺省/0/正整数及无 offset 回退时行为精确', () => {
  const nodeWithOffset = {
    position: {
      start: { offset: 12, line: 2, column: 1 },
      end: { offset: 48, line: 4, column: 4 },
    },
  };
  assert.equal(makeMarkdownBlockId('pre', nodeWithOffset), 'md-pre-12-48');
  assert.equal(makeMarkdownBlockId('pre', nodeWithOffset, 0), 'md-pre-12-48');
  assert.equal(makeMarkdownBlockId('pre', nodeWithOffset, 100), 'md-pre-112-148');
  assert.equal(makeMarkdownBlockId('code', nodeWithOffset, 25), 'md-code-37-73');

  const nodeWithoutOffset = {
    position: {
      start: { line: 5, column: 3 },
      end: { line: 8, column: 1 },
    },
  };
  assert.equal(makeMarkdownBlockId('pre', nodeWithoutOffset), 'md-pre-L5C3');
  assert.equal(makeMarkdownBlockId('pre', nodeWithoutOffset, 200), 'md-pre-L5C3');
});

// ---------------------------------------------------------------------------
// 4. streamStatus.js (B11 & B05 结算回归)
// ---------------------------------------------------------------------------

test('B11-1: workGroupTurnAliases 超过 400 项容量上限后淘汰最旧别名对，最近登记仍生效', () => {
  linkWorkGroupTurnAliases(['r393-old-a', 'r393-old-b']);

  const totalNewPairs = 420;
  for (let i = 0; i < totalNewPairs; i += 1) {
    linkWorkGroupTurnAliases([`r393-t-${i}-a`, `r393-t-${i}-b`]);
  }

  setWorkGroupExpanded('r393-old-a', 0, true);
  assert.equal(getWorkGroupExpanded('r393-old-a', 0), true);
  assert.equal(getWorkGroupExpanded('r393-old-b', 0), undefined);

  const lastA = `r393-t-${totalNewPairs - 1}-a`;
  const lastB = `r393-t-${totalNewPairs - 1}-b`;
  setWorkGroupExpanded(lastA, 0, true);
  assert.equal(getWorkGroupExpanded(lastB, 0), true);
});

test('B11-2: settleLiveWorkGroupBucket 结算后清空实时桶与关联别名回合记录，恢复默认折叠态', () => {
  const bucketKey = 'r393-live-bucket-1';
  const settledA = 'r393-settled-turn-a';
  const settledB = 'r393-settled-turn-b';

  linkWorkGroupTurnAliases([settledA, settledB]);
  setLiveWorkGroupExpanded(bucketKey, 2, true);
  setWorkGroupExpanded(settledA, 2, true);
  assert.equal(getLiveWorkGroupExpanded(bucketKey, 2), true);
  assert.equal(getWorkGroupExpanded(settledB, 2), true);

  settleLiveWorkGroupBucket(bucketKey, [settledA]);

  assert.equal(getLiveWorkGroupExpanded(bucketKey, 2), undefined);
  assert.equal(getWorkGroupExpanded(settledA, 2), undefined);
  assert.equal(getWorkGroupExpanded(settledB, 2), undefined);
});

// ---------------------------------------------------------------------------
// 5. splitStableStreamBlocks(text) (B02 / B03)
// ---------------------------------------------------------------------------

test('B02-2: splitStableStreamBlocks 空串契约与多可预览代码围栏偏移精确对齐', () => {
  const splitStableStreamBlocks = loadSplitStableStreamBlocks();

  assert.deepEqual(splitStableStreamBlocks(''), {
    blocks: [],
    blockOffsets: [],
    tail: '',
    tailOffset: 0,
  });

  const text = [
    '开头说明段落。',
    '',
    '```html',
    '<div>hello</div>',
    '```',
    '',
    '中间段落。',
    '',
    '```mermaid',
    'graph TD; A-->B;',
    '```',
    '',
    '尾部正在输入',
  ].join('\n');

  const res = splitStableStreamBlocks(text);
  assert.equal(res.blocks.length, res.blockOffsets.length);
  assert.equal(res.blocks.length >= 2, true);

  for (let i = 0; i < res.blocks.length; i += 1) {
    assert.equal(
      text.startsWith(res.blocks[i], res.blockOffsets[i]),
      true,
      `block[${i}] 起点偏移 ${res.blockOffsets[i]} 与原文不对齐`,
    );
    assert.equal(
      text.slice(res.blockOffsets[i], res.blockOffsets[i] + res.blocks[i].length),
      res.blocks[i],
    );
  }
  if (res.tail) {
    assert.equal(text.startsWith(res.tail, res.tailOffset), true);
  }

  const htmlIdx = res.blocks.findIndex((b) => b.includes('```html'));
  const mermaidIdx = res.blocks.findIndex((b) => b.includes('```mermaid'));
  assert.notEqual(htmlIdx, -1, '应封包 html 代码围栏');
  assert.notEqual(mermaidIdx, -1, '应封包 mermaid 代码围栏');
  assert.notEqual(res.blockOffsets[htmlIdx], res.blockOffsets[mermaidIdx]);
  assert.equal(res.blockOffsets[htmlIdx], text.indexOf('```html'));
  assert.equal(res.blockOffsets[mermaidIdx], text.indexOf('```mermaid'));
});

test('B03-1: 行首行内三反引号段落后接无语言多段代码块不得在空行处劈开', () => {
  const splitStableStreamBlocks = loadSplitStableStreamBlocks();
  const text = '```npm run build``` 会重新编译前端。\n\n```\nconst a = 1;\n\nconst b = 2;\n```\n\n结尾段落。';

  const res = splitStableStreamBlocks(text);
  const allParts = [...res.blocks, res.tail].filter(Boolean);
  const containingBoth = allParts.some(
    (part) => part.includes('const a = 1;') && part.includes('const b = 2;'),
  );
  assert.equal(containingBoth, true, '无语言代码块必须在同一块内保留内部空行');
});

test('B03-2: 前导 1 空格缩进松散有序/无序列表保持在同一列表块内不拆碎', () => {
  const splitStableStreamBlocks = loadSplitStableStreamBlocks();

  const ordered = ' 1. 第一项\n\n 2. 第二项';
  const orderedRes = splitStableStreamBlocks(ordered);
  assert.equal(orderedRes.blocks.length, 0, '松散有序列表末尾未遇非列表段前不应提前封包拆碎');
  assert.equal(orderedRes.tail, ordered);

  const unordered = ' - 甲\n\n - 乙';
  const unorderedRes = splitStableStreamBlocks(unordered);
  assert.equal(unorderedRes.blocks.length, 0, '松散无序列表末尾未遇非列表段前不应提前封包拆碎');
  assert.equal(unorderedRes.tail, unordered);
});

test('B03-3: 流式追加松散列表过程中 blocks.length 严格单调不减', () => {
  const splitStableStreamBlocks = loadSplitStableStreamBlocks();
  const full = '1. 第一项\n\n2. 第二项\n\n普通段落\n\n下一段';

  let prevLen = 0;
  for (let i = 1; i <= full.length; i += 1) {
    const prefix = full.slice(0, i);
    const res = splitStableStreamBlocks(prefix);
    assert.equal(
      res.blocks.length >= prevLen,
      true,
      `在前缀长度 ${i} (${JSON.stringify(prefix)}) 处 blocks.length 从 ${prevLen} 退回 ${res.blocks.length}`,
    );
    prevLen = res.blocks.length;
  }
  assert.equal(prevLen >= 1, true, '完整多段文本应至少封包 1 个稳定块');
});

test('B03-4: 含 $$ 数学块或 [ref]: 链接引用定义时回退整段 tail 回归', () => {
  const splitStableStreamBlocks = loadSplitStableStreamBlocks();

  const mathText = '前文段落。\n\n$$\nE = mc^2\n$$\n\n后文段落。';
  const mathRes = splitStableStreamBlocks(mathText);
  assert.deepEqual(mathRes.blocks, []);
  assert.equal(mathRes.tail, mathText);

  const refText = '参见 [文档][ref]。\n\n[ref]: https://example.com\n\n后文段落。';
  const refRes = splitStableStreamBlocks(refText);
  assert.deepEqual(refRes.blocks, []);
  assert.equal(refRes.tail, refText);
});

// ---------------------------------------------------------------------------
// 6. client/src/index.css 响应式布局契约 (B07)
// ---------------------------------------------------------------------------

test('B07-1: 首页 <380px 极窄态工具栏单行不折行、文件夹胶囊紧凑包裹且选择器宽度为 auto', () => {
  const cssPath = path.join(PROJECT_ROOT, 'client/src/index.css');
  const css = fs.readFileSync(cssPath, 'utf8');
  const marker380 = '@container cgui-composer-shell (min-width: 380px)';
  const idx380 = css.indexOf(marker380);
  assert.notEqual(idx380, -1, `未找到容器查询: ${marker380}`);

  const narrowCss = css.slice(0, idx380);

  const toolsDecls = collectCssDeclarations(
    narrowCss,
    (sel) => sel === '.cgui-home-composer .cgui-composer-tools',
  );
  assert.equal(getLastDeclaration(toolsDecls, 'flex-wrap'), 'nowrap');

  const wrapDecls = collectCssDeclarations(
    narrowCss,
    (sel) => sel === '.cgui-home-composer .cgui-composer-tools .cgui-home-project-wrap',
  );
  const wrapFlex = getLastDeclaration(wrapDecls, 'flex');
  assert.equal(wrapFlex, '0 1 auto', `期望 flex: 0 1 auto，实际: ${wrapFlex}`);
  assert.equal(getLastDeclaration(wrapDecls, 'min-width'), '0');
  const wrapMaxWidth = getLastDeclaration(wrapDecls, 'max-width');
  assert.notEqual(wrapMaxWidth, null, '必须设置有限的 max-width');
  assert.notEqual(wrapMaxWidth, 'none');

  const selectorDecls = collectCssDeclarations(
    narrowCss,
    (sel) => sel.includes('[data-testid="project-selector"]'),
  );
  const selectorWidth = getLastDeclaration(selectorDecls, 'width');
  assert.equal(selectorWidth, 'auto', `期望 [data-testid="project-selector"] width: auto，实际: ${selectorWidth}`);
});

test('B07-2: 首页 >=560px 容器查询下的 .cgui-home-project-wrap 不设大于 0 的强制 min-width', () => {
  const cssPath = path.join(PROJECT_ROOT, 'client/src/index.css');
  const css = fs.readFileSync(cssPath, 'utf8');
  const block560 = extractContainerBlock(css, '@container cgui-composer-shell (min-width: 560px)');

  const wrapDecls = collectCssDeclarations(
    block560,
    (sel) => sel.includes('.cgui-home-project-wrap'),
  );
  const minWidthVal = getLastDeclaration(wrapDecls, 'min-width');
  if (minWidthVal !== null) {
    const numeric = parseFloat(minWidthVal);
    assert.equal(
      Number.isFinite(numeric) ? numeric <= 0 : minWidthVal === 'auto',
      true,
      `>=560px .cgui-home-project-wrap 不应设置大于 0 的 min-width，实际: ${minWidthVal}`,
    );
  }
});
