#!/usr/bin/env node
// 单测:r295 侧栏批量删除会话 —— 跨工作区并集/差集全选、隐藏已选提示、useMultiSelect 同步重入锁、
// 删除进行中禁用退出守卫、SessionItem 无嵌套 button 与重命名重置。
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { toggleVisibleSelection, countHiddenSelected } from '../../client/src/utils/multiSelect.js';

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const clientDir = join(ROOT, 'client');
const requireCjs = createRequire(import.meta.url);

// ── 1. 跨工作区 / 过滤态并集与差集纯函数 ────────────────────────────────────
{
  // 场景 A: 已选了折叠工作区 p1::s1，当前展开可见 p2::s2, p2::s3 → 点「全选」应做并集，不丢 p1::s1
  const selected = new Set(['p1::s1', 'p2::s2']);
  const visible = ['p2::s2', 'p2::s3'];
  const afterSelectAll = toggleVisibleSelection(selected, visible);
  assert.deepEqual(afterSelectAll.sort(), ['p1::s1', 'p2::s2', 'p2::s3'], '并集全选应保留折叠工作区已选 p1::s1');

  // 场景 B: 当前可见全部已在选中集内 → 点「取消全选」仅做差集移除可见项，保留 p1::s1
  const afterUnselectAll = toggleVisibleSelection(new Set(afterSelectAll), visible);
  assert.deepEqual(afterUnselectAll, ['p1::s1'], '差集取消全选应仅移除当前可见项，保留 p1::s1');

  // 场景 C: 可见列表为空时保持原集合不变
  assert.deepEqual(toggleVisibleSelection(selected, []), ['p1::s1', 'p2::s2'], '空可见列表不清空既有选中');

  // 场景 D: 隐藏已选计数
  assert.equal(countHiddenSelected(new Set(['p1::s1', 'p1::s2', 'p2::s3']), ['p2::s3', 'p2::s4']), 2, '应准确统计 2 条隐藏已选项');
  assert.equal(countHiddenSelected(new Set(['p2::s3']), ['p2::s3', 'p2::s4']), 0, '全部可见时隐藏计数为 0');
  assert.equal(countHiddenSelected(new Set(['p1::s1']), null), 0, '未传可见列表时隐藏计数为 0');
}

// ── 2. 源码守卫：UnifiedSidebar / App / MultiSelect 关键安全边界 ────────────
{
  const sb = readFileSync(join(ROOT, 'client/src/components/UnifiedSidebar.jsx'), 'utf8');
  assert.match(sb, /data-testid="sidebar-batch-delete-toggle"\s+disabled=\{ms\.busy(?:\s*\|\|[^}]+)?\}/,
    '顶部多选切换按钮在删除进行中必须含 ms.busy 禁用守卫');
  assert.match(sb, /disabled:opacity-40 disabled:cursor-not-allowed/,
    '顶部多选切换按钮带禁用态视觉反馈');
  assert.match(sb, /const exitBatchSelect = useCallback\(\(\) => \{\s*if \(ms\.busy\) return;/,
    'exitBatchSelect 入口有 if (ms.busy) return 硬守卫');
  assert.match(sb, /useStore\.getState\(\)\.markSessionDeleting\?\.\(targetSids\);\s*try \{\s*const r = await fetch\('\/api\/sessions\/batch-delete',\s*\{\s*method:\s*'POST',/,
    'r363 批量删除须在 markSessionDeleting 后紧跟 try 发起单次 POST /api/sessions/batch-delete');
  assert.match(sb, /finally \{\s*useStore\.getState\(\)\.unmarkSessionDeleting\?\.\(targetSids\);/,
    'r363 批量删除须在 finally 中释放 unmarkSessionDeleting');

  const sd = readFileSync(join(ROOT, 'client/src/utils/sessionDelete.js'), 'utf8');
  assert.match(sd, /\/api\/sessions\/\$\{encodeURIComponent\(rawSid\)\}\?projectHash=\$\{encodeURIComponent\(projectHash\)\}/,
    '单条 DELETE 路径对 sessionId 与 projectHash 均做 encodeURIComponent');

  const app = readFileSync(join(ROOT, 'client/src/App.jsx'), 'utf8');
  const siStart = app.indexOf('export const SessionItem = React.memo');
  const siEnd = app.indexOf('export const FORK_RUNNING_CONFIRM', siStart);
  const si = app.slice(siStart, siEnd);
  assert.match(si, /useEffect\(\(\) => \{\s*if \(selMode\)\s*(?:\{[\s\S]*?setRenaming\(false\);[\s\S]*?\}|setRenaming\(false\);)\s*\},\s*\[selMode\]\);/,
    '进入 selMode 时必须重置 renaming 状态');
  assert.match(si, /<SelCheckbox checked=\{checked\} size=\{1[34]\} decorative \/>/,
    'SessionItem 在 div[role="button"] 内必须用 decorative 模式渲染非交互 span');

  const ms = readFileSync(join(ROOT, 'client/src/components/MultiSelect.jsx'), 'utf8');
  assert.match(ms, /const busyRef = useRef\(false\);/, 'useMultiSelect 必须持有同步 busyRef 锁');
  assert.match(ms, /if \(busyRef\.current \|\| selected\.size === 0\) return null;/, 'runDelete 入口同步校验重入锁与空选');
  assert.match(ms, /min-w-\[110px\]/, 'BatchBar 左侧计数带 min-w-[110px] 防窄栏挤成竖排');
}

// ── 3. 真跑 useMultiSelect 重入锁 + BatchBar 隐藏计数渲染（esbuild 打包） ──────
{
  let esbuild;
  try {
    esbuild = requireCjs(join(clientDir, 'node_modules/esbuild'));
    requireCjs(join(clientDir, 'node_modules/react-dom/server'));
  } catch {
    console.log('! 跳过 esbuild 运行时子段:未找到 client/node_modules/esbuild');
    console.log('check-r295-sidebar-batch-delete: pure + guard checks passed');
    process.exit(0);
  }

  const work = mkdtempSync(join(tmpdir(), 'cgui-r295-ms-'));
  try {
    const entry = join(work, 'entry.jsx');
    const msPath = JSON.stringify(join(clientDir, 'src/components/MultiSelect.jsx'));
    writeFileSync(entry, `
      import React from 'react';
      import { renderToStaticMarkup } from 'react-dom/server';
      import { useMultiSelect, BatchBar, SelCheckbox } from ${msPath};
      export { React, renderToStaticMarkup, useMultiSelect, BatchBar, SelCheckbox };
    `);

    const mockConfirmPlugin = {
      name: 'mock-confirm',
      setup(build) {
        build.onResolve({ filter: /confirmDialog\.jsx$/ }, () => ({ path: 'mock-confirm', namespace: 'mock' }));
        build.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({
          contents: `
            export const __ctrl = {
              get count() { return globalThis.__r295ConfirmCount || 0; },
              resolve(v) { const r = globalThis.__r295ConfirmResolve; globalThis.__r295ConfirmResolve = null; r?.(v); },
            };
            export function confirmDialog() {
              globalThis.__r295ConfirmCount = (globalThis.__r295ConfirmCount || 0) + 1;
              return new Promise((res) => { globalThis.__r295ConfirmResolve = res; });
            }
          `,
          loader: 'js',
        }));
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
      plugins: [mockConfirmPlugin],
      logLevel: 'silent',
    });

    const { React, renderToStaticMarkup, useMultiSelect, BatchBar, SelCheckbox } = requireCjs(join(work, 'bundle.cjs'));

    // 3a. BatchBar 隐藏计数与 SelCheckbox decorative 渲染验证
    const htmlHidden = renderToStaticMarkup(React.createElement(BatchBar, {
      count: 5,
      busy: false,
      onDelete: () => {},
      onExit: () => {},
      noun: '个会话',
      allIds: ['p2::a', 'p2::b', 'p2::c'],
      onSetAll: () => {},
      selectedSet: new Set(['p1::x', 'p1::y', 'p2::a', 'p2::b', 'p2::c']),
    }));
    assert.ok(htmlHidden.includes('已选 5 个会话（含 2 隐藏）'), '存在隐藏已选时 BatchBar 应显示隐藏条数提示');
    assert.ok(htmlHidden.includes('取消全选'), '当前可见 3 条均已选时按钮应显示「取消全选」');
    assert.ok(htmlHidden.includes('min-w-[110px]'), '计数 span 含 min-w-[110px]');

    const htmlDeco = renderToStaticMarkup(React.createElement(SelCheckbox, { checked: true, decorative: true, size: 13 }));
    assert.ok(htmlDeco.startsWith('<span') && !htmlDeco.includes('<button'), 'decorative 模式必须渲染 span 而非 button');
    assert.ok(htmlDeco.includes('aria-hidden="true"'), 'decorative 模式带 aria-hidden="true"');

    // 3b. 用极简 hooks harness 真跑 useMultiSelect，验证双击重入锁与 exit 锁
    const reactStubPlugin = {
      name: 'react-stub',
      setup(build) {
        build.onResolve({ filter: /^react$/ }, () => ({ path: 'react-stub', namespace: 'stub' }));
        build.onResolve({ filter: /Icon\.jsx$/ }, () => ({ path: 'icon-stub', namespace: 'stub' }));
        build.onLoad({ filter: /^icon-stub$/, namespace: 'stub' }, () => ({
          contents: 'export const CheckSquare = () => null; export const Square = () => null;',
          loader: 'js',
        }));
        build.onLoad({ filter: /^react-stub$/, namespace: 'stub' }, () => ({
          contents: `
            let sIdx = 0, rIdx = 0;
            const states = [], refs = [];
            export const __reset = () => { sIdx = 0; rIdx = 0; };
            export const __clear = () => { states.length = 0; refs.length = 0; sIdx = 0; rIdx = 0; };
            export function useState(init) {
              const i = sIdx++;
              if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
              const set = (v) => { states[i] = typeof v === 'function' ? v(states[i]) : v; };
              return [states[i], set];
            }
            export function useRef(init) {
              const i = rIdx++;
              if (!(i in refs)) refs[i] = { current: init };
              return refs[i];
            }
            export function useCallback(fn) { return fn; }
            export default { useState, useRef, useCallback };
          `,
          loader: 'js',
        }));
      },
    };
    const harnessEntry = join(work, 'harness.jsx');
    writeFileSync(harnessEntry, `
      import { __reset, __clear } from 'react';
      import { useMultiSelect } from ${msPath};
      export { __reset, __clear, useMultiSelect };
    `);
    await esbuild.build({
      entryPoints: [harnessEntry],
      bundle: true,
      format: 'cjs',
      platform: 'node',
      outfile: join(work, 'harness.cjs'),
      jsx: 'automatic',
      nodePaths: [join(clientDir, 'node_modules')],
      plugins: [reactStubPlugin, mockConfirmPlugin],
      logLevel: 'silent',
    });

    const h = requireCjs(join(work, 'harness.cjs'));
    const renderHook = () => { h.__reset(); return h.useMultiSelect(); };

    h.__clear();
    globalThis.__r295ConfirmCount = 0;
    let api = renderHook();
    api.enter();
    api = renderHook();
    api.toggle('p1::s1');
    api.toggle('p1::s2');
    api = renderHook();
    assert.equal(api.selMode, true);
    assert.equal(api.count, 2);

    // 双击「删除所选」：在 confirmDialog 尚未 resolve 的同一同步帧内连续调用两次 runDelete
    const deleted = [];
    const p1 = api.runDelete(async (id) => { deleted.push(id); }, { noun: '个会话', sequential: true });
    const p2 = api.runDelete(async (id) => { deleted.push(id); }, { noun: '个会话', sequential: true });
    assert.equal(await p2, null, '第二次并发重入调用必须立即返回 null');
    assert.equal(globalThis.__r295ConfirmCount, 1, '双击绝不得压入第二个 confirmDialog');

    // 删除/确认窗口期间调用 exit() 必须被 busyRef 拦住
    api.exit();
    api = renderHook();
    assert.equal(api.selMode, true, '确认/删除期间 exit() 不得退出多选态');
    assert.equal(api.count, 2, '确认/删除期间 exit() 不得清空已选');

    // 模拟用户点取消 → 锁释放，可再次触发 runDelete
    globalThis.__r295ConfirmResolve(false);
    assert.equal(await p1, null, '取消确认应返回 null');
    assert.deepEqual(deleted, [], '取消确认不调用 deleteOne');

    // 再次点击「删除所选」并确认
    api = renderHook();
    const p3 = api.runDelete(async (id) => { deleted.push(id); }, { noun: '个会话', sequential: true });
    assert.equal(globalThis.__r295ConfirmCount, 2, '取消释放锁后应允许再次弹出确认框');
    globalThis.__r295ConfirmResolve(true);
    const res = await p3;
    assert.deepEqual(res, { total: 2, ok: 2, failed: [] });
    assert.deepEqual(deleted, ['p1::s1', 'p1::s2']);
    api = renderHook();
    assert.equal(api.selMode, false, '删除完成后自动退出多选态');
    assert.equal(api.count, 0, '删除完成后已选集清空');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

console.log('check-r295-sidebar-batch-delete: all passed');
