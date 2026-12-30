#!/usr/bin/env node
// r370 全站统一下拉控件（UiSelect）白盒单测与零裸 <select> 词法守卫：
// 1. 零依赖单遍 JS/JSX/TS 词法扫描器（含 8 类正反边界自测），校验全仓业务代码（仅豁免 client/src/genui/upstream/）0 处裸 <select>；
// 2. 静态红线守卫 + 纯 Node（无 window/document/fetch）SSR 零副作用渲染验证；
// 3. client/src/utils/uiSelect.js 纯状态机、escAction.js combobox 兼容与 ui-select-helper.mjs 契约单测。
// Run: node tests/unit/check-r370-unified-select.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  buildEnvSelectOptions,
  computeOptionsFingerprint,
  findFirstEnabledIndex,
  findLastEnabledIndex,
  findOptionIndexByValue,
  isNonEmptySelectValue,
  isSameSelectValue,
  normalizeSelectOptions,
  resolveDisplayText,
  resolveInitialActiveIndex,
  resolveSyncedActiveIndex,
  resolveTypeaheadMatch,
  stepActiveIndex,
} from '../../client/src/utils/uiSelect.js';
import { readEffectiveUiZoom, parsePositiveZoom } from '../../client/src/utils/popover.js';
import { isEditableTarget } from '../../client/src/utils/escAction.js';
import * as uiSelectHelper from '../acceptance/ui-select-helper.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const clientSrc = path.join(root, 'client', 'src');
const clientDir = path.join(root, 'client');
const requireCjs = createRequire(import.meta.url);

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}\n      ${String(err?.message || err).split('\n').join('\n      ')}`);
  }
}

// ── 1. 零依赖单遍 JS/JSX/TS 词法扫描器（识别真实 JSX <select> 标签） ────────
const EXPR_PREFIX_KEYWORDS = new Set([
  'return', 'case', 'throw', 'yield', 'await', 'typeof', 'void', 'delete',
  'in', 'of', 'instanceof', 'new', 'else', 'do', 'export', 'default', 'extends',
]);

function isIdentStart(ch) {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$';
}
function isIdentPart(ch) {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9');
}

/**
 * 单遍词法扫描源码中的真实 JSX `<select` 起始标签（跨行匹配 `/<select(?:\s|\/|>)/`）。
 * 准确跳过行/块注释、字符串、正则字面量（含字符类 [...]）、模板静态文本、比较表达式、TS 泛型，
 * 并准确追踪 JSX 文本区（忽略英文撇号）与嵌套模板 `${...}` 内的真实 JSX 标签。
 */
export function scanRawSelectTags(source, { allowJsx = true, isTs = false } = {}) {
  const hits = [];
  if (!allowJsx) return hits;

  const len = source.length;
  let i = 0;
  let line = 1;

  // 上下文栈元素：
  // - { kind: 'js', prev: 'start' | 'end', braceDepth: number, fromTemplate?: boolean, fromJsx?: boolean }
  // - { kind: 'template' }
  // - { kind: 'jsx_tag', tagName: string }
  // - { kind: 'jsx_children', tagName: string }
  const stack = [{ kind: 'js', prev: 'start', braceDepth: 0 }];
  const top = () => stack[stack.length - 1];

  const advance = (n = 1) => {
    for (let k = 0; k < n && i < len; k += 1) {
      if (source[i] === '\n') line += 1;
      i += 1;
    }
  };

  const skipQuoted = (quote) => {
    advance(1);
    while (i < len) {
      const ch = source[i];
      if (ch === '\\') { advance(2); continue; }
      if (ch === quote) { advance(1); return; }
      advance(1);
    }
  };

  const skipRegex = () => {
    advance(1); // opening /
    let inClass = false;
    while (i < len) {
      const ch = source[i];
      if (ch === '\\') { advance(2); continue; }
      if (ch === '[') { inClass = true; advance(1); continue; }
      if (ch === ']') { inClass = false; advance(1); continue; }
      if (ch === '/' && !inClass) {
        advance(1);
        while (i < len && /[a-z]/i.test(source[i])) advance(1);
        return;
      }
      if (ch === '\n') return;
      advance(1);
    }
  };

  const tryOpenJsxAt = () => {
    // 当前 source[i] === '<'
    const next = source[i + 1] || '';
    if (next === '>') {
      advance(2);
      stack.push({ kind: 'jsx_children', tagName: '' });
      return true;
    }
    if (!isIdentStart(next)) return false;

    // 读取标签名（支持 Member.Tag 与 namespace:tag）
    let j = i + 1;
    while (j < len && (isIdentPart(source[j]) || source[j] === '.' || source[j] === '-' || source[j] === ':')) j += 1;
    const tagName = source.slice(i + 1, j);
    const afterChar = source[j] || '';

    // TSX 箭头函数泛型排除：`<select extends ...>` 或 `<select, ...>`
    if (isTs) {
      const rest = source.slice(j);
      if (/^\s*,\s*/.test(rest) || /^\s+extends\b/.test(rest)) return false;
    }

    if (afterChar !== '' && !/[\s/>]/.test(afterChar)) return false;

    if (tagName === 'select') {
      hits.push({ line, snippet: source.slice(i, Math.min(len, i + 40)).replace(/\s+/g, ' ') });
    }
    advance(j - i);
    stack.push({ kind: 'jsx_tag', tagName });
    return true;
  };

  while (i < len) {
    const ctx = top();
    const ch = source[i];
    const next = source[i + 1] || '';

    if (ctx.kind === 'template') {
      if (ch === '\\') { advance(2); continue; }
      if (ch === '`') {
        advance(1);
        stack.pop();
        if (top().kind === 'js') top().prev = 'end';
        continue;
      }
      if (ch === '$' && next === '{') {
        advance(2);
        stack.push({ kind: 'js', prev: 'start', braceDepth: 1, fromTemplate: true });
        continue;
      }
      advance(1);
      continue;
    }

    if (ctx.kind === 'jsx_tag') {
      if (ch === '/' && next === '>') {
        advance(2);
        stack.pop();
        if (top().kind === 'js') top().prev = 'end';
        continue;
      }
      if (ch === '>') {
        advance(1);
        ctx.kind = 'jsx_children';
        continue;
      }
      if (ch === '"' || ch === "'") {
        skipQuoted(ch);
        continue;
      }
      if (ch === '{') {
        advance(1);
        stack.push({ kind: 'js', prev: 'start', braceDepth: 1, fromJsx: true });
        continue;
      }
      if (ch === '/' && next === '/') {
        advance(2);
        while (i < len && source[i] !== '\n') advance(1);
        continue;
      }
      if (ch === '/' && next === '*') {
        advance(2);
        while (i < len && !(source[i] === '*' && source[i + 1] === '/')) advance(1);
        if (i < len) advance(2);
        continue;
      }
      advance(1);
      continue;
    }

    if (ctx.kind === 'jsx_children') {
      // JSX 文本区内忽略单引号/双引号撇号（Don't 等），仅识别 `{` 与 `<`
      if (ch === '{') {
        advance(1);
        stack.push({ kind: 'js', prev: 'start', braceDepth: 1, fromJsx: true });
        continue;
      }
      if (ch === '<') {
        if (next === '/') {
          advance(2);
          while (i < len && source[i] !== '>') advance(1);
          if (i < len) advance(1);
          stack.pop();
          if (top().kind === 'js') top().prev = 'end';
          continue;
        }
        if (tryOpenJsxAt()) continue;
      }
      advance(1);
      continue;
    }

    // ctx.kind === 'js'
    if (/\s/.test(ch)) { advance(1); continue; }

    // 注释或正则或除号
    if (ch === '/' && next === '/') {
      advance(2);
      while (i < len && source[i] !== '\n') advance(1);
      continue;
    }
    if (ch === '/' && next === '*') {
      advance(2);
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) advance(1);
      if (i < len) advance(2);
      continue;
    }
    if (ch === '/') {
      if (ctx.prev === 'start') {
        skipRegex();
        ctx.prev = 'end';
      } else {
        advance(1);
        ctx.prev = 'start';
      }
      continue;
    }

    // 字符串与模板
    if (ch === '"' || ch === "'") {
      skipQuoted(ch);
      ctx.prev = 'end';
      continue;
    }
    if (ch === '`') {
      advance(1);
      stack.push({ kind: 'template' });
      continue;
    }

    // 花括号追踪（含模板 ${...} 与 JSX {...} 出口）
    if (ch === '{') {
      advance(1);
      ctx.braceDepth += 1;
      ctx.prev = 'start';
      continue;
    }
    if (ch === '}') {
      advance(1);
      ctx.braceDepth -= 1;
      if (ctx.braceDepth === 0 && (ctx.fromTemplate || ctx.fromJsx)) {
        stack.pop();
        continue;
      }
      ctx.prev = 'end';
      continue;
    }

    // JSX 起始 vs 比较/泛型
    if (ch === '<') {
      if (ctx.prev === 'start' && tryOpenJsxAt()) continue;
      advance(1);
      ctx.prev = 'start';
      continue;
    }

    // 标识符 / 关键字
    if (isIdentStart(ch)) {
      let j = i + 1;
      while (j < len && isIdentPart(source[j])) j += 1;
      const word = source.slice(i, j);
      advance(j - i);
      ctx.prev = EXPR_PREFIX_KEYWORDS.has(word) ? 'start' : 'end';
      continue;
    }

    // 数字
    if (ch >= '0' && ch <= '9') {
      let j = i + 1;
      while (j < len && /[0-9a-zA-Z._]/.test(source[j])) j += 1;
      advance(j - i);
      ctx.prev = 'end';
      continue;
    }

    // 括号与运算符
    if (ch === ')' || ch === ']') {
      advance(1);
      ctx.prev = 'end';
      continue;
    }
    if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      advance(2);
      ctx.prev = 'end';
      continue;
    }
    if (ch === '=' && next === '>') {
      advance(2);
      ctx.prev = 'start';
      continue;
    }
    advance(1);
    ctx.prev = 'start';
  }

  return hits;
}

console.log('r370 全站统一下拉控件（UiSelect）单测与守卫');

await check('1.1 词法扫描器 8 类正反边界自测（注释/JSX撇号/跨行/正则/字符类/比较/嵌套模板/TS泛型）', () => {
  // ① 注释
  assert.equal(scanRawSelectTags('// <select>\n/* <select name="x"> */\nconst a = <div>{/* <select /> */}</div>;').length, 0, '边界1: 注释不误报');
  // ② JSX 英文撇号 vs JS 字符串
  assert.equal(scanRawSelectTags("const x = <div>Don't break <select value='a'><option /></select></div>;").length, 1, '边界2a: JSX 撇号后真实 <select> 必命中');
  assert.equal(scanRawSelectTags("const s = \"Don't <select />\"; const s2 = '<select>';").length, 0, '边界2b: JS 字符串内不误报');
  // ③ 跨行 <select\n
  assert.equal(scanRawSelectTags('function F() { return (\n  <select\n    value="a"\n  />\n); }').length, 1, '边界3: 跨行 <select\\n 必命中');
  // ④ 含 \' 与 /* 的正则字面量
  assert.equal(scanRawSelectTags("const r = /'\\/\\*<select>/g; return <select />;").length, 1, '边界4: 正则内不误报、正则后真实 <select> 必命中');
  assert.equal(scanRawSelectTags("const r = /'\\/\\*<select>/g; return <div />;").length, 0, '边界4b: 仅正则内含 <select> 不误报');
  // ⑤ 正则字符类 /['"<]/
  assert.equal(scanRawSelectTags("const r = /['\"<]/; return <select />;").length, 1, '边界5: 字符类内引号与 < 不破坏扫描');
  assert.equal(scanRawSelectTags("const r = /[<]select>/;").length, 0, '边界5b: 字符类本身不误报');
  // ⑥ 比较表达式 a < select && b > c
  assert.equal(scanRawSelectTags('if (a < select && b > c) { x = a<select; }').length, 0, '边界6: 比较表达式不误报');
  // ⑦ 嵌套模板 ${}
  assert.equal(scanRawSelectTags('const s = `outer <select> ${ok ? <select /> : `inner <select>`}`;').length, 1, '边界7a: 模板静态区不误报、插值区真 <select> 必命中');
  assert.equal(scanRawSelectTags('const s = `outer <select> ${`inner <select>`}`;').length, 0, '边界7b: 纯嵌套模板文本不误报');
  // ⑧ TS 泛型
  assert.equal(scanRawSelectTags('const m = new Map<select, number>(); type Box<select> = select[]; const g = <select extends string>(x: select) => x;', { isTs: true }).length, 0, '边界8a: TS 泛型不误报');
  assert.equal(scanRawSelectTags('const g = <T,>(x: T) => <select value={String(x)} />;', { isTs: true }).length, 1, '边界8b: TSX 泛型函数体内的真 <select> 必命中');
  assert.equal(scanRawSelectTags('type Foo = Bar<select>;', { allowJsx: false, isTs: true }).length, 0, '边界8c: 纯 .ts 文件不解析 JSX');
});

await check('1.2 全仓业务源码零裸 <select>（仅豁免 client/src/genui/upstream/）', () => {
  const exemptRoot = path.join(clientSrc, 'genui', 'upstream');
  const violations = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (full === exemptRoot || ent.name === 'generated') continue;
        walk(full);
      } else if (/\.(?:js|jsx|ts|tsx)$/.test(ent.name)) {
        const src = fs.readFileSync(full, 'utf8');
        const isTs = /\.tsx?$/.test(ent.name);
        const allowJsx = !/\.ts$/.test(ent.name);
        const hits = scanRawSelectTags(src, { allowJsx, isTs });
        for (const h of hits) {
          violations.push(`${path.relative(root, full)}:${h.line}: ${h.snippet}`);
        }
      }
    }
  };
  walk(clientSrc);
  assert.deepEqual(violations, [], `发现业务源码残留裸 <select>:\n${violations.join('\n')}`);
});

// ── 2. 静态红线守卫与纯 Node SSR 零副作用验证 ────────────────────────────────
await check('2.1 UiSelect.jsx 与 AnchoredPopover.jsx 静态规范与零 store 依赖守卫', () => {
  const uiSelectSrc = fs.readFileSync(path.join(clientSrc, 'components', 'UiSelect.jsx'), 'utf8');
  const popoverSrc = fs.readFileSync(path.join(clientSrc, 'components', 'AnchoredPopover.jsx'), 'utf8');
  const BARE_VP_RE = /\b\d+(?:\.\d+)?(?:vw|vh|dvh)\b/;

  for (const [name, src] of [['UiSelect.jsx', uiSelectSrc], ['AnchoredPopover.jsx', popoverSrc]]) {
    assert.equal(/from\s+['"]lucide-react['"]/.test(src), false, `${name} 严禁直连 lucide-react`);
    assert.equal(/\bbackdrop-blur\b/.test(src), false, `${name} 严禁使用 backdrop-blur`);
    assert.equal(/sessionStore/.test(src), false, `${name} 严禁依赖 sessionStore`);
    const codeOnly = src.split('\n').filter((l) => !/^\s*(?:\/\/|\*|\/\*)/.test(l)).join('\n');
    assert.equal(BARE_VP_RE.test(codeOnly), false, `${name} 严禁裸 vw/vh/dvh`);
  }
  assert.ok(uiSelectSrc.includes('isImeReactKeydown('), 'UiSelect.jsx 必须调用 isImeReactKeydown');
  assert.ok(popoverSrc.includes('isImeKeydown('), 'AnchoredPopover.jsx 必须调用 isImeKeydown');
  assert.ok(popoverSrc.includes('stopImmediatePropagation'), 'AnchoredPopover.jsx Escape 捕获必须使用 stopImmediatePropagation');
});

await check('2.2 纯 Node 环境（无 window/document/fetch）SSR 渲染 UiSelect 零副作用', async () => {
  let esbuild;
  try {
    esbuild = requireCjs(path.join(clientDir, 'node_modules/esbuild'));
    requireCjs(path.join(clientDir, 'node_modules/react-dom/server'));
  } catch {
    console.log('    ! 跳过 SSR 子项：未找到 client/node_modules/esbuild 或 react-dom');
    return;
  }

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r370-ssr-'));
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    throw new Error(`UiSelect SSR 不应触发网络请求: ${url}`);
  };
  try {
    assert.equal(typeof globalThis.window, 'undefined', '验证前提：纯 Node 下无 window');
    assert.equal(typeof globalThis.document, 'undefined', '验证前提：纯 Node 下无 document');

    const entry = path.join(work, 'entry.jsx');
    writeFileSyncSafe(entry, [
      "import React from 'react';",
      "import { renderToStaticMarkup } from 'react-dom/server';",
      `import { UiSelect } from ${JSON.stringify(path.join(clientSrc, 'components/UiSelect.jsx'))};`,
      'export const renderSelect = (props) => renderToStaticMarkup(React.createElement(UiSelect, props));',
    ].join('\n'));
    await esbuild.build({
      entryPoints: [entry],
      bundle: true,
      format: 'cjs',
      platform: 'node',
      outfile: path.join(work, 'bundle.cjs'),
      jsx: 'automatic',
      nodePaths: [path.join(clientDir, 'node_modules')],
      logLevel: 'silent',
      loader: { '.js': 'jsx', '.css': 'empty' },
    });
    const { renderSelect } = requireCjs(path.join(work, 'bundle.cjs'));

    // 常规渲染 + 数值 0 保护 + 关闭态零 listbox DOM
    const html0 = renderSelect({
      value: 0,
      name: 'count',
      'data-testid': 'ssr-zero',
      options: [{ value: 0, label: '零次' }, { value: 1, label: '一次' }],
    });
    assert.match(html0, /role="combobox"/, '触发框具备 role="combobox"');
    assert.match(html0, /aria-haspopup="listbox"/, '触发框具备 aria-haspopup="listbox"');
    assert.match(html0, /aria-expanded="false"/, '关闭态 aria-expanded="false"');
    assert.match(html0, /data-value="0"/, '数值 0 正确写入 data-value="0"');
    assert.ok(html0.includes('零次'), '数值 0 命中标签显示');
    assert.match(html0, /<input type="hidden" name="count" value="0"/, '显式传 name 时渲染隐藏表单字段');
    assert.equal(html0.includes('role="listbox"'), false, '关闭态零 listbox DOM 渲染');
    assert.equal(html0.includes('role="option"'), false, '关闭态零 option DOM 渲染');

    // 不传 name 时无 hidden input；禁用已选项正确回显标签
    const htmlDis = renderSelect({
      value: 'turbo',
      options: [
        { value: 'fast', label: '快速' },
        { value: 'turbo', label: '极速（已禁用）', disabled: true },
      ],
    });
    assert.equal(htmlDis.includes('type="hidden"'), false, '未传 name 不渲染 hidden input');
    assert.ok(htmlDis.includes('极速（已禁用）'), '历史值命中禁用项时回显该项 label');

    // 越界非空有效值原样回退显示
    const htmlFallback = renderSelect({
      value: 'custom-legacy-val',
      placeholder: '请选择',
      options: [{ value: 'a', label: 'A' }],
    });
    assert.ok(htmlFallback.includes('custom-legacy-val'), '不在列表内的非空有效值原样回显');
  } finally {
    globalThis.fetch = prevFetch;
    fs.rmSync(work, { recursive: true, force: true });
  }
});

function writeFileSyncSafe(file, content) {
  fs.writeFileSync(file, content, 'utf8');
}

// ── 3. 纯逻辑与 helper 契约单测 ─────────────────────────────────────────────
await check('3.1 uiSelect.js 值匹配、数值 0、空态占位、禁用已选项与同值跳过', () => {
  assert.equal(isNonEmptySelectValue(0), true, '数值 0 为非空有效值');
  assert.equal(isNonEmptySelectValue('0'), true);
  assert.equal(isNonEmptySelectValue(''), false);
  assert.equal(isNonEmptySelectValue(null), false);
  assert.equal(isNonEmptySelectValue(undefined), false);

  assert.equal(isSameSelectValue(1, '1'), true, '数字与等值字符串判同值');
  assert.equal(isSameSelectValue('', null), true, '空串与 null 判同值');
  assert.equal(isSameSelectValue(0, ''), false, '0 与空串不同值');

  const { flat, groups } = normalizeSelectOptions([
    { value: '', label: '默认（全部）' },
    {
      label: '分组 A',
      options: [
        { value: 0, label: '零' },
        { value: 'dis', label: '历史禁选项', disabled: true },
      ],
    },
  ]);
  assert.equal(flat.length, 3);
  assert.equal(groups.length, 2);
  assert.equal(findOptionIndexByValue(flat, 0), 1);

  // 空值时显式 { value: '' } 标签优先于 placeholder
  assert.equal(resolveDisplayText({ flatOptions: flat, value: '', placeholder: '占位' }).text, '默认（全部）');
  // 无空值项时回落 placeholder
  const noEmpty = normalizeSelectOptions([{ value: 'a', label: 'A' }]).flat;
  const ph = resolveDisplayText({ flatOptions: noEmpty, value: '', placeholder: '请选择' });
  assert.equal(ph.text, '请选择');
  assert.equal(ph.isPlaceholder, true);
  // 历史值命中禁用项
  assert.equal(resolveDisplayText({ flatOptions: flat, value: 'dis' }).text, '历史禁选项');
  // 越界非空值原样展示
  assert.equal(resolveDisplayText({ flatOptions: flat, value: 'unknown-v' }).text, 'unknown-v');
});

await check('3.2 uiSelect.js 游标初始化、全禁用防死循环、钳位步进与指纹动态重算', () => {
  const opts = normalizeSelectOptions([
    { value: 'a', label: 'Alpha', disabled: true },
    { value: 'b', label: 'Beta' },
    { value: 'c', label: 'Gamma', disabled: true },
    { value: 'd', label: 'Delta' },
    { value: 'e', label: 'Echo', disabled: true },
  ]).flat;

  // 首次展开：命中禁用项时落到首个可用项
  assert.equal(resolveInitialActiveIndex(opts, 'a'), 1);
  assert.equal(resolveInitialActiveIndex(opts, 'd'), 3);
  assert.equal(resolveInitialActiveIndex(opts, 'missing'), 1);

  // 首末可用项与钳位（不回绕、跳过禁用项）
  assert.equal(findFirstEnabledIndex(opts), 1);
  assert.equal(findLastEnabledIndex(opts), 3);
  assert.equal(stepActiveIndex(opts, 1, 1), 3, '向下跳过禁用项 c 落到 d');
  assert.equal(stepActiveIndex(opts, 3, 1), 3, '末可用项向下钳位不回绕');
  assert.equal(stepActiveIndex(opts, 3, -1), 1, '向上跳过禁用项 c 落到 b');
  assert.equal(stepActiveIndex(opts, 1, -1), 1, '首可用项向上钳位不回绕');

  // 全禁用与空列表防死循环返回 -1
  const allDisabled = normalizeSelectOptions([{ value: 'x', label: 'X', disabled: true }]).flat;
  assert.equal(resolveInitialActiveIndex(allDisabled, 'x'), -1);
  assert.equal(stepActiveIndex(allDisabled, -1, 1), -1);
  assert.equal(stepActiveIndex([], -1, 1), -1);

  // 指纹检测与展开态动态重算（activeValue > value > firstEnabled > -1）
  const fp1 = computeOptionsFingerprint(opts);
  const opts2 = normalizeSelectOptions([
    { value: 'x', label: 'NewFirst' },
    { value: 'b', label: 'Beta' },
    { value: 'd', label: 'Delta' },
  ]).flat;
  assert.notEqual(computeOptionsFingerprint(opts2), fp1);
  assert.equal(resolveSyncedActiveIndex(opts2, { activeValue: 'd', value: 'b' }), 2, '保持 activeValue 新位置');
  assert.equal(resolveSyncedActiveIndex(opts2, { activeValue: 'removed', value: 'b' }), 1, 'activeValue 消失后回落 value');
  assert.equal(resolveSyncedActiveIndex(opts2, { activeValue: 'removed', value: 'also-gone' }), 0, '均失效时回落首个可用项');
});

await check('3.3 uiSelect.js Typeahead 同字符循环、异字符多字拼接与空格语义', () => {
  const opts = normalizeSelectOptions([
    { value: '1', label: 'Asia/Kolkata' },
    { value: '2', label: 'Asia/Seoul', disabled: true },
    { value: '3', label: 'Asia/Shanghai' },
    { value: '4', label: 'America/New York' },
    { value: '5', label: 'America/Los Angeles' },
    { value: '6', label: 'UTC' },
  ]).flat;

  // 空缓冲 Space 不进入 Typeahead（交上层确认）
  assert.equal(resolveTypeaheadMatch(opts, { prevQuery: '', key: ' ', activeIndex: 0 }), null);

  // 从 UTC(5) 开始连按 'a' 循环跳转（自动跳过 disabled 的 Asia/Seoul）
  const r1 = resolveTypeaheadMatch(opts, { prevQuery: '', key: 'a', activeIndex: 5 });
  assert.deepEqual(r1, { nextQuery: 'a', matchIndex: 0 }, '第1次 a 命中 Asia/Kolkata');
  const r2 = resolveTypeaheadMatch(opts, { prevQuery: r1.nextQuery, key: 'a', activeIndex: r1.matchIndex });
  assert.deepEqual(r2, { nextQuery: 'a', matchIndex: 2 }, '第2次 a 跳过禁用项命中 Asia/Shanghai 且缓冲保持单字符');
  const r3 = resolveTypeaheadMatch(opts, { prevQuery: r2.nextQuery, key: 'a', activeIndex: r2.matchIndex });
  assert.deepEqual(r3, { nextQuery: 'a', matchIndex: 3 }, '第3次 a 命中 America/New York');

  // 切入不同字符恢复多字符前缀拼接（从 America/New York 接着拼 'm' → 'am'，再打到空格拼多词）
  const r4 = resolveTypeaheadMatch(opts, { prevQuery: r3.nextQuery, key: 'm', activeIndex: r3.matchIndex });
  assert.equal(r4.nextQuery, 'am');
  assert.equal(r4.matchIndex, 3);

  // 非空缓冲中键入空格支持多词前缀匹配
  let q = '';
  let idx = 5;
  for (const ch of 'america/los a') {
    const res = resolveTypeaheadMatch(opts, { prevQuery: q, key: ch, activeIndex: idx });
    assert.ok(res, `字符 ${JSON.stringify(ch)} 应被 Typeahead 消费`);
    q = res.nextQuery;
    if (res.matchIndex >= 0) idx = res.matchIndex;
  }
  assert.equal(q, 'america/los a');
  assert.equal(idx, 4, '多词含空格前缀精准命中 America/Los Angeles');
});

await check('3.4 escAction.js isEditableTarget 兼容 role="combobox" 与 ui-select-helper.mjs 契约', () => {
  assert.equal(isEditableTarget({ tagName: 'BUTTON', getAttribute: (k) => (k === 'role' ? 'combobox' : null) }), true, 'role="combobox" 识别为可编辑目标');
  assert.equal(isEditableTarget({ tagName: 'BUTTON', getAttribute: () => null }), false, '普通按钮不误判');
  assert.equal(isEditableTarget({ tagName: 'SELECT' }), true, '兼容原生 SELECT');

  // ui-select-helper.mjs 公开接口与 CSS 属性选择器转义契约
  for (const fn of ['escapeCssAttrValue', 'getUiSelectListbox', 'openUiSelect', 'closeUiSelect', 'readUiSelectValue', 'readUiSelectText', 'readUiSelectOptions', 'selectUiOption']) {
    assert.equal(typeof uiSelectHelper[fn], 'function', `ui-select-helper 缺少导出 ${fn}`);
  }
  assert.equal(
    uiSelectHelper.escapeCssAttrValue('C:\\Users\\demo\\"proj"'),
    'C:\\\\Users\\\\demo\\\\\\"proj\\"',
    'Windows 反斜杠与双引号正确转义',
  );
  assert.equal(
    uiSelectHelper.escapeCssAttrValue(':r12:-listbox'),
    ':r12:-listbox',
    'React useId 带冒号 id 放入 [id="..."] 安全保真',
  );
});

await check('3.5 R1 审查回归：EnvEditor 空值不输出字面量 null/undefined、readEffectiveUiZoom 同源与 useId 无静态硬编码', () => {
  // EnvEditor 空值（null / undefined / ''）绝不产生字面量 "null" 或 "undefined"
  for (const raw of [null, undefined, '']) {
    const res = buildEnvSelectOptions(['1', '0'], raw);
    assert.equal(res.value, '', `raw=${String(raw)} 应归一为空串`);
    assert.equal(res.options[0].value, '');
    assert.equal(res.options[0].label, '（未设置）');
    for (const o of res.options) {
      assert.notEqual(o.label, 'null');
      assert.notEqual(o.label, 'undefined');
      assert.notEqual(o.value, 'null');
      assert.notEqual(o.value, 'undefined');
    }
  }
  const hitPreset = buildEnvSelectOptions(['1', '0'], '1');
  assert.equal(hitPreset.value, '1');
  assert.equal(hitPreset.options.length, 2);
  const customVal = buildEnvSelectOptions(['1', '0'], 'custom');
  assert.equal(customVal.value, 'custom');
  assert.equal(customVal.options[0].label, 'custom');

  // readEffectiveUiZoom 覆盖 80%/100%/125%/150%（含百分比、小数与 --ui-zoom 回退）
  for (const [inlineZ, cssZ, want] of [
    ['0.8', '1', 0.8],
    ['80%', '1', 0.8],
    ['1', '1.25', 1],
    ['125%', '1', 1.25],
    ['1.5', '1', 1.5],
    ['', '0.8', 0.8],
    ['normal', '1.25', 1.25],
    ['', '', 1],
  ]) {
    const z = readEffectiveUiZoom(
      { documentElement: { style: { zoom: inlineZ } } },
      () => ({ getPropertyValue: (k) => (k === '--ui-zoom' ? cssZ : '') }),
    );
    assert.equal(z, want, `inline=${inlineZ} css=${cssZ} 期望 ${want}`);
  }
  assert.equal(parsePositiveZoom('0%'), null);

  // AnchoredPopover.jsx 80% 缩放不二次截断 + 8 处 label/UiSelect 改用 useId() 无静态硬编码 id
  const popSrc = fs.readFileSync(path.join(clientSrc, 'components', 'AnchoredPopover.jsx'), 'utf8');
  assert.doesNotMatch(popSrc, /min\(\$\{pos\.maxWidth\}px,\s*calc\(var\(--app-w/, '不得对已标定 maxWidth 做二次 min(--app-w) 截断');
  assert.doesNotMatch(popSrc, /min\(\$\{pos\.maxHeight\}px,\s*calc\(var\(--app-h/, '不得对已标定 maxHeight 做二次 min(--app-h) 截断');
  const mcpSrc = fs.readFileSync(path.join(clientSrc, 'components', 'McpForm.jsx'), 'utf8');
  const setSrc = fs.readFileSync(path.join(clientSrc, 'components', 'SettingsPanel.jsx'), 'utf8');
  for (const oldStaticId of [
    'cgui-mcp-template-select',
    'cgui-mcp-transport-select',
    'cgui-mcp-scope-select',
    'cgui-keep-alive-idle-select',
    'cgui-stall-timeout-select',
    'cgui-auto-compact-window-select',
    'cgui-auto-audit-model-select',
    'cgui-mcp-param-target-select',
  ]) {
    assert.equal(mcpSrc.includes(oldStaticId), false, `McpForm 不应残留硬编码 id ${oldStaticId}`);
    assert.equal(setSrc.includes(oldStaticId), false, `SettingsPanel 不应残留硬编码 id ${oldStaticId}`);
  }
});

console.log(`\ncheck-r370-unified-select: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
