#!/usr/bin/env node
// r274/r275 Phase 1: macOS Overlay 标题栏底座、5 条 Tauri v2 权限、
// 与 useAtomicTopbarGroups 真实 gap / 非组占位 / 缓存评估单测
// node tests/unit/check-r274-macos-overlay-titlebar.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MIN_TOPBAR_DRAG_RESERVE_PX,
  computeTopbarAvailableWidth,
  computeAtomicTopbarState,
} from '../../client/src/hooks/useAtomicIconGroup.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

let pass = 0;
let fail = 0;
function check(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail += 1;
    console.error(`  ✗ ${name}\n    ${e.message}`);
  }
}

check('1. src-tauri/src/lib.rs 仅在 macOS 下启用 TitleBarStyle::Overlay 与 hidden_title(true)', () => {
  const rs = read('src-tauri/src/lib.rs');
  assert.match(
    rs,
    /#\[cfg\(target_os = "macos"\)\]\s*let window_builder = window_builder\s*\.title_bar_style\(tauri::TitleBarStyle::Overlay\)\s*\.hidden_title\(true\);/,
    'lib.rs 须在 #[cfg(target_os = "macos")] 下为 window_builder 配置 TitleBarStyle::Overlay 与 hidden_title(true)',
  );
  assert.match(rs, /data-tauri-drag-region/, '启动页 splash_url 须包含顶部拖动条');
  assert.match(rs, /\.min_inner_size\(900\.0,\s*600\.0\)/, '窗口最小尺寸 900x600 保持不变');
});

check('2. src-tauri/capabilities/window-badge.json 严格声明 6 条合法权限且保留 windows/remote.urls', () => {
  const cap = JSON.parse(read('src-tauri/capabilities/window-badge.json'));
  assert.deepEqual(cap.windows, ['main']);
  assert.equal(cap.remote?.urls?.length, 11);
  assert.equal(cap.remote.urls[0], 'http://127.0.0.1:6677');
  assert.equal(cap.remote.urls[10], 'http://127.0.0.1:6687');

  const expectedPerms = [
    'core:window:allow-set-badge-count',
    'core:window:allow-set-title',
    'core:window:allow-start-dragging',
    'core:window:allow-internal-toggle-maximize',
    'core:window:allow-is-fullscreen',
    'core:window:allow-set-theme',
  ];
  assert.deepEqual([...cap.permissions].sort(), [...expectedPerms].sort(), '权限列表须严格为这 6 条合法权限');
  assert.ok(!cap.permissions.includes('core:window:allow-toggle-maximize'), '不得包含无效权限名 core:window:allow-toggle-maximize');
});

check('3. useAtomicTopbarGroups 源码扣除真实 padding/columnGap/非组占位，且 resize 仅读缓存评估', () => {
  const hook = read('client/src/hooks/useAtomicIconGroup.js');
  const idx = hook.indexOf('export function useAtomicTopbarGroups');
  assert.ok(idx >= 0, '找不到 useAtomicTopbarGroups');
  const body = hook.slice(idx);
  assert.match(body, /paddingLeft/, 'useAtomicTopbarGroups 须扣除 header paddingLeft');
  assert.match(body, /paddingRight/, 'useAtomicTopbarGroups 须扣除 header paddingRight');
  assert.match(body, /columnGap/, 'useAtomicTopbarGroups 须扣除真实 columnGap');
  assert.match(body, /widthsRef/, 'useAtomicTopbarGroups 须使用 widthsRef 缓存展开/纯图标宽');
  assert.match(body, /evaluateFromCache/, 'resize 回调须走缓存评估');
  const roIdx = body.indexOf('new ResizeObserver');
  assert.ok(roIdx > 0, '应创建 ResizeObserver');
  const roTail = body.slice(roIdx);
  assert.doesNotMatch(roTail, /measureAll\(/, 'ResizeObserver 回调内不得同步调用 measureAll');
  assert.doesNotMatch(roTail, /ro\.observe\((leftEl|modelEl|sysEl)\)/, 'ResizeObserver 只观察 header，避免切类触发震荡');
});

check('4. computeTopbarAvailableWidth 精确扣除真实 padding、columnGap×间隔数、非组占位与拖动区保底 ≥24px', () => {
  assert.equal(MIN_TOPBAR_DRAG_RESERVE_PX, 24);
  // header=1000, padL=78, padR=12, gap=8, 4 个可见直系子项(3个间隔=24), nonGroup=60, extra=17, dragMin=12(<24 保底24)
  // avail = 1000 - 90 - 24 - 60 - 17 - 24 = 785
  const avail = computeTopbarAvailableWidth({
    headerClientWidth: 1000,
    paddingLeft: 78,
    paddingRight: 12,
    columnGap: 8,
    visibleChildCount: 4,
    nonGroupWidth: 60,
    extraContainerOverhead: 17,
    dragRegionMinWidth: 12,
  });
  assert.equal(avail, 785);

  // 拖动区声明更大 minWidth（40px）时以 40px 计
  const availBigDrag = computeTopbarAvailableWidth({
    headerClientWidth: 1000,
    paddingLeft: 12,
    paddingRight: 12,
    columnGap: 8,
    visibleChildCount: 3,
    nonGroupWidth: 0,
    extraContainerOverhead: 0,
    dragRegionMinWidth: 40,
  });
  // 1000 - 24 - 16 - 40 = 920
  assert.equal(availBigDrag, 920);

  // 极端窄宽不返回负数
  assert.equal(computeTopbarAvailableWidth({ headerClientWidth: 50, paddingLeft: 78 }), 0);
});

check('5. computeAtomicTopbarState 多组宽阶梯退化（sys -> left -> model）与滞回防抖边界准确', () => {
  const widths = {
    text: { left: 320, model: 280, sys: 180 }, // allText = 780
    icon: { left: 120, model: 110, sys: 80 },  // sysIcon = 680, sysLeftIcon = 480
  };
  const h = 12;

  // 780 刚好放得下全图文
  assert.deepEqual(
    computeAtomicTopbarState({ availWidth: 780, widths, prevState: { left: false, model: false, sys: false }, hysteresis: h }),
    { left: false, model: false, sys: false },
  );

  // 779 -> sys 退化
  const s1 = computeAtomicTopbarState({ availWidth: 779, widths, prevState: { left: false, model: false, sys: false }, hysteresis: h });
  assert.deepEqual(s1, { left: false, model: false, sys: true });

  // 回升到 791 (< 780 + 12) 保持 sys 退化不震荡
  assert.deepEqual(
    computeAtomicTopbarState({ availWidth: 791, widths, prevState: s1, hysteresis: h }),
    { left: false, model: false, sys: true },
  );
  // 回升到 792 (>= 780 + 12) 恢复全图文
  assert.deepEqual(
    computeAtomicTopbarState({ availWidth: 792, widths, prevState: s1, hysteresis: h }),
    { left: false, model: false, sys: false },
  );

  // 降到 679 (< 680) -> sys + left 退化
  const s2 = computeAtomicTopbarState({ availWidth: 679, widths, prevState: s1, hysteresis: h });
  assert.deepEqual(s2, { left: true, model: false, sys: true });

  // 降到 479 (< 480) -> sys + left + model 全部退化
  const s3 = computeAtomicTopbarState({ availWidth: 479, widths, prevState: s2, hysteresis: h });
  assert.deepEqual(s3, { left: true, model: true, sys: true });

  // 滞回带内 491 (< 480 + 12) 保持全退化
  assert.deepEqual(
    computeAtomicTopbarState({ availWidth: 491, widths, prevState: s3, hysteresis: h }),
    { left: true, model: true, sys: true },
  );
  // 拉宽到 492 -> model 恢复，sys + left 仍保持退化
  assert.deepEqual(
    computeAtomicTopbarState({ availWidth: 492, widths, prevState: s3, hysteresis: h }),
    { left: true, model: false, sys: true },
  );
});

check('5b. computeAtomicTopbarState 无 left 组（单窗格会话态 text.left=0, icon.left=0）阶梯退化与滞回边界', () => {
  const widths = {
    text: { left: 0, model: 280, sys: 180 }, // allText = 460
    icon: { left: 0, model: 110, sys: 80 },  // sysIcon = 360
  };
  const h = 12;

  // 460 放得下全图文
  assert.deepEqual(
    computeAtomicTopbarState({ availWidth: 460, widths, prevState: { left: false, model: false, sys: false }, hysteresis: h }),
    { left: false, model: false, sys: false },
  );

  // 459 -> sys 退化，left 恒为 false
  const s1 = computeAtomicTopbarState({ availWidth: 459, widths, prevState: { left: false, model: false, sys: false }, hysteresis: h });
  assert.deepEqual(s1, { left: false, model: false, sys: true });

  // 滞回带内 471 (< 460 + 12) 保持 sys 退化
  assert.deepEqual(
    computeAtomicTopbarState({ availWidth: 471, widths, prevState: s1, hysteresis: h }),
    { left: false, model: false, sys: true },
  );
  // 472 (>= 460 + 12) 恢复全图文
  assert.deepEqual(
    computeAtomicTopbarState({ availWidth: 472, widths, prevState: s1, hysteresis: h }),
    { left: false, model: false, sys: false },
  );

  // 降到 359 (< 360) -> sys + model 退化，left 仍恒为 false
  const s2 = computeAtomicTopbarState({ availWidth: 359, widths, prevState: s1, hysteresis: h });
  assert.deepEqual(s2, { left: false, model: true, sys: true });

  // model 滞回带内 371 (< 360 + 12) 保持 model 退化
  assert.deepEqual(
    computeAtomicTopbarState({ availWidth: 371, widths, prevState: s2, hysteresis: h }),
    { left: false, model: true, sys: true },
  );
  // 拉宽到 372 (>= 360 + 12) -> model 恢复，sys 保持退化，left 恒为 false
  assert.deepEqual(
    computeAtomicTopbarState({ availWidth: 372, widths, prevState: s2, hysteresis: h }),
    { left: false, model: false, sys: true },
  );
  // 从旧残留 left:true 状态恢复大屏 -> 全部归 false，绝不卡死
  assert.deepEqual(
    computeAtomicTopbarState({ availWidth: 600, widths, prevState: { left: true, model: true, sys: true }, hysteresis: h }),
    { left: false, model: false, sys: false },
  );
});

check('6. r275 Phase 2: macOS Tauri 原生全屏态动态同步 data-cgui-mac-overlay 与 CSS 78px 安全区避让', () => {
  const app = read('client/src/App.jsx');
  const css = read('client/src/index.css');
  assert.match(app, /@tauri-apps\/api\/window/, 'App.jsx 须动态导入 @tauri-apps/api/window 检测全屏');
  assert.match(app, /getCurrentWindow\(\)/, 'App.jsx 须通过 getCurrentWindow() 获取当前窗口');
  assert.match(app, /isFullscreen\(\)/, 'App.jsx 须调用 win.isFullscreen() 判定原生全屏态');
  assert.match(app, /onResized\(/, 'App.jsx 须监听 win.onResized 响应全屏切换');
  assert.match(app, /setAttribute\('data-cgui-mac-overlay',\s*'1'\)/, '非全屏 macOS Tauri 须挂 data-cgui-mac-overlay="1"');
  assert.match(app, /removeAttribute\('data-cgui-mac-overlay'\)/, '进入原生全屏或非 macOS Tauri 须移除 data-cgui-mac-overlay');
  assert.match(app, /<div\s+data-tauri-drag-region=""\s+className="flex-1 min-w-6 self-stretch"\s*\/>/, '贯通顶栏须包含明确可拖动空白区');
  assert.match(
    css,
    /:root\[data-cgui-mac-overlay="1"\]:not\(\[data-cgui-sidebar-collapsed="1"\]\)\s+\[data-cgui="sidebar-header"\]:not\(\[data-cgui-topbar-displaced="1"\]\)\s*\{[^}]*padding-left:\s*calc\(78px \/ var\(--ui-zoom,\s*1\)\);/s,
    'index.css 须在展开态为 [data-cgui="sidebar-header"] 提供 78px 左安全区',
  );
  assert.match(
    css,
    /:root\[data-cgui-mac-overlay="1"\]\[data-cgui-sidebar-collapsed="1"\]\s+\[data-cgui="topbar"\]:not\(\[data-cgui-topbar-displaced="1"\]\)\s*\{[^}]*padding-left:\s*calc\(78px \/ var\(--ui-zoom,\s*1\)\);/s,
    'index.css 须在收起态为 [data-cgui="topbar"] 提供 78px 左安全区',
  );
});

console.log(`\ncheck-r274-macos-overlay-titlebar: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
