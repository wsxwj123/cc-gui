#!/usr/bin/env node
// 单测:r11-p5-2 会话行 ⋯ 菜单弹层夹紧 —— 水平容器夹紧纯函数矩阵(窄栏/贴右缘/
// 回落视口)+ AnchoredPopover 扩参向后兼容(既有消费点零行为变化)+ 菜单接线。
// 变异哨兵(实际验证过红):clampPopoverX 删容器夹紧分支 → t1 贴右缘用例红。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { clampPopoverX, popoverMaxWidth, parsePositiveZoom, readEffectiveUiZoom } from '../../client/src/utils/popover.js';

// t1 夹紧矩阵
{
  // 无容器 = 纯视口夹紧(既有行为)
  assert.equal(clampPopoverX({ left: 100, width: 176, pad: 8, vw: 1280, container: null }), 100, 't1: 无容器不动');
  assert.equal(clampPopoverX({ left: -30, width: 176, pad: 8, vw: 1280, container: null }), 8, 't1: 视口左夹紧');
  assert.equal(clampPopoverX({ left: 1200, width: 176, pad: 8, vw: 1280, container: null }), 1280 - 8 - 176, 't1: 视口右夹紧');
  // 贴右缘:菜单右缘必须 ≤ 容器右缘-8(⋯按钮在侧栏右缘,align=right 原位会溢出)
  const sidebar = { left: 0, right: 300, width: 300 };
  const l = clampPopoverX({ left: 290 - 176, width: 176, pad: 8, vw: 1280, container: sidebar });
  assert.ok(l + 176 <= sidebar.right - 8, 't1: 菜单右缘 ≤ 侧栏右缘-8(哨兵锚)');
  // 溢出更狠的情况(anchor 超出容器)同样拉回
  const l2 = clampPopoverX({ left: 400, width: 176, pad: 8, vw: 1280, container: sidebar });
  assert.equal(l2 + 176, sidebar.right - 8, 't1: 溢出容器整体拉回右缘内');
  // 左缘守卫:窄容器下不越左
  const l3 = clampPopoverX({ left: -100, width: 176, pad: 8, vw: 1280, container: sidebar });
  assert.ok(l3 >= sidebar.left + 8, 't1: 容器左缘+8 守卫');
  // 容器夹紧后仍受视口兜底(容器右缘超视口时)
  const offscreen = { left: 1200, right: 1500, width: 300 };
  const l4 = clampPopoverX({ left: 1400, width: 176, pad: 8, vw: 1280, container: offscreen });
  assert.ok(l4 + 176 <= 1280 - 8, 't1: 视口兜底压过容器');
  // 宽度上限:min(内容宽, 容器宽-16),floor 120;无容器 null
  assert.equal(popoverMaxWidth(300), 284, 't1: 宽容器 = 容器宽-16');
  assert.equal(popoverMaxWidth(120), 120, 't1: 窄容器 floor 120');
  assert.equal(popoverMaxWidth(0), null, 't1: 非法宽 null(不设上限)');
  assert.equal(popoverMaxWidth(NaN), null, 't1: NaN null');
}

// t2 组件接线:扩参默认向后兼容;容器缺失回落;菜单传参;既有消费点零变化
{
  const sel = readFileSync(new URL('../../client/src/components/AnchoredPopover.jsx', import.meta.url), 'utf8');
  assert.match(sel, /gap: gapProp = 8,/, 't2: 扩参默认值=旧行为(gap 8)');
  assert.match(sel, /clampSelector = null/, 't2: 扩参默认值=旧行为(无容器)');
  assert.match(sel, /document\.querySelector\(clampSelector\)\?\.getBoundingClientRect\(\) \|\| null/, 't2: 容器找不到回落 null=纯视口夹紧');
  assert.match(sel, /left = clampPopoverX\(\{ left, width: effectiveWRect, pad: padX, vw, container \}\);/, 't2: 水平夹紧走纯函数(单一改动点)');
  assert.match(sel, /popoverMaxWidth\(container\.width\)/, 't2: 窄栏宽度上限接线');
  assert.match(sel, /const z = readEffectiveUiZoom\(\);/, 't2: measureNow 统一走 readEffectiveUiZoom');
  assert.match(sel, /const key = String\(readEffectiveUiZoom\(\)\);/, 't2: fixedCalibration 缓存键与 readEffectiveUiZoom 同源');
  assert.match(sel, /pos\?\.maxWidth\s*!=\s*null\s*\?\s*`\$\{pos\.maxWidth\}px`\s*:\s*'calc\(var\(--app-w,\s*100%\)\s*-\s*16px\)'/, 't2: 标定后直接输出 px 消除 80% 缩放二次截断，首帧兜底走 --app-w 且零裸 vw');
  assert.match(sel, /pos\?\.maxHeight\s*!=\s*null\s*\?\s*`\$\{pos\.maxHeight\}px`\s*:\s*'calc\(var\(--app-h,\s*100%\)\s*-\s*16px\)'/, 't2: 高度上限标定后直接输出 px，首帧兜底走 --app-h 且零裸 dvh');
  assert.match(sel, /maxWidth:\s*(?:pos\.maxWidth|maxWidthStyle)/, 't2: 上限落到弹层 style');
  const app = readFileSync(new URL('../../client/src/App.jsx', import.meta.url), 'utf8');
  assert.match(app, /gap=\{4\} clampSelector="\.sidebar-flank"/, 't2: ⋯ 菜单=行下 4px+侧栏容器夹紧');
  // 既有消费点零行为变化:HomeState 项目选择器不传新参(默认路径)
  const home = app.slice(app.indexOf('function HomeState('), app.indexOf('// ─── CLI-style spinner'));
  const homePopover = home.slice(home.indexOf('<AnchoredPopover'), home.indexOf('</AnchoredPopover>'));
  assert.doesNotMatch(homePopover, /clampSelector|gap=/, 't2: HomeState 消费点未传新参(零行为变化)');
  // 全仓 clampSelector 只有 ⋯ 菜单一个消费点
  assert.equal((app.match(/clampSelector="/g) || []).length, 1, 't2: 容器夹紧仅 ⋯ 菜单启用(注释提及不计)');
}

// t3 四档缩放（80%/100%/125%/150%）readEffectiveUiZoom 同源解析与跨内核标定验证
{
  assert.equal(parsePositiveZoom('80%'), 0.8);
  assert.equal(parsePositiveZoom('125%'), 1.25);
  assert.equal(parsePositiveZoom('1.5'), 1.5);
  assert.equal(parsePositiveZoom('normal'), null);
  assert.equal(parsePositiveZoom('0'), null);
  assert.equal(parsePositiveZoom('-1'), null);

  const mockEnv = (inlineZoom, cssVarZoom) => {
    const doc = { documentElement: { style: { zoom: inlineZoom } } };
    const getStyle = () => ({ getPropertyValue: (k) => (k === '--ui-zoom' ? cssVarZoom : '') });
    return readEffectiveUiZoom(doc, getStyle);
  };
  assert.equal(mockEnv('0.8', '1'), 0.8, 't3: html.style.zoom 优先于 --ui-zoom');
  assert.equal(mockEnv('125%', '1'), 1.25, 't3: 百分比 html.style.zoom 准确折算');
  assert.equal(mockEnv('', '1.5'), 1.5, 't3: html.style.zoom 留空时回退 --ui-zoom');
  assert.equal(mockEnv('normal', '0.8'), 0.8, 't3: html.style.zoom 非法时回退 --ui-zoom');
  assert.equal(mockEnv('', ''), 1, 't3: 均缺失默认 1');

  // 四档缩放下 Chromium(sx=z) 与 WKWebView(sx=1) 输出一致布局宽度，且 80% 下 maxWidth=1234 > 1000 不二次截断
  const innerW = 1000;
  const cases = [
    { z: 0.8, wantMaxW: 1234, anchorLeftLayout: 780, wantLeftLayout: 780 },
    { z: 1.0, wantMaxW: 984, anchorLeftLayout: 780, wantLeftLayout: 732 },
    { z: 1.25, wantMaxW: 784, anchorLeftLayout: 600, wantLeftLayout: 532 },
    { z: 1.5, wantMaxW: 650, anchorLeftLayout: 460, wantLeftLayout: 398.6667 },
  ];
  for (const { z, wantMaxW, anchorLeftLayout, wantLeftLayout } of cases) {
    for (const sx of [z, 1]) {
      const vw = innerW * (sx / z);
      const padX = 8 * sx;
      const maxWRect = Math.max(0, vw - 2 * padX);
      const maxWidth = Math.max(0, Math.floor(maxWRect / sx));
      assert.equal(maxWidth, wantMaxW, `t3: z=${z} sx=${sx} maxWidth 应为 ${wantMaxW}`);
      const effWRect = 260 * sx;
      const leftRect = clampPopoverX({ left: anchorLeftLayout * sx, width: effWRect, pad: padX, vw, container: null });
      const leftLayout = leftRect / sx;
      assert.ok(Math.abs(leftLayout - wantLeftLayout) < 0.01, `t3: z=${z} sx=${sx} leftLayout=${leftLayout} 应为 ${wantLeftLayout}`);
    }
  }
}

console.log('check-popover-clamp: all passed');
