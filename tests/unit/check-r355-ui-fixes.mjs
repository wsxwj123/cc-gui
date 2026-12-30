#!/usr/bin/env node
// r355-ui-split-and-preview-polish 白盒守卫单测：
// 覆盖 14 项修复中的纯逻辑与关键源码/CSS 契约（不替代 Playwright 黑盒验收）。
// Run: node tests/unit/check-r355-ui-fixes.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  formatLocalDateKey,
  getMatchedPoetryList,
  pickDailyPoetry,
  pullNextPoetry,
} from '../../client/src/data/homePoetry.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

let passed = 0;
let failed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}\n      ${String(err?.message || err)}`);
  }
}

check('R355-01: HomeState 移除外层 pb-10 且使用严格 0.5 垂直居中算式', () => {
  const app = read('client/src/App.jsx');
  const shellMatch = app.match(/data-testid="home-focus-shell"[\s\S]{0,220}className="([^"]+)"/);
  assert.ok(shellMatch, '未找到 home-focus-shell');
  assert.equal(/\bpb-10\b/.test(shellMatch[1]), false, 'home-focus-shell 不应再携带 pb-10');
  assert.match(app, /Math\.round\(Math\.max\(0,\s*shellH - baseH\)\s*\*\s*0\.5\)/, 'recompute 须按 0.5 严格居中');
});

check('R355-02: pickDailyPoetry 同自然日确定性一致、连续 4 天 >= 3 句、无 14s 自动轮播且点击防连重', () => {
  assert.equal(formatLocalDateKey(new Date(2026, 5, 15, 10, 0, 0)), '2026-06-15');
  const list = getMatchedPoetryList('summer', 'morning', 'clear');
  assert.ok(list.length >= 4, `候选诗句数量过少: ${list.length}`);
  const d1a = pickDailyPoetry(list, '2026-06-15');
  const d1b = pickDailyPoetry(list, '2026-06-15');
  assert.equal(d1a.text, d1b.text, '同一自然日必须返回同一诗句');

  const fourDays = ['2026-06-15', '2026-06-16', '2026-06-17', '2026-06-18']
    .map((k) => pickDailyPoetry(list, k)?.text);
  assert.ok(new Set(fourDays).size >= 3, `连续 4 天须至少覆盖 3 句不同诗句，实际: ${fourDays.join(' | ')}`);

  // 连续点击 10 次严格防连重且覆盖 >= 6 句
  let queue = [];
  let last = d1a.text;
  const seen = [last];
  for (let i = 0; i < 10; i += 1) {
    const next = pullNextPoetry(queue, list, last);
    assert.ok(next.item && next.item.text !== last, `第 ${i + 1} 次换句不得连续重复`);
    queue = next.queue;
    last = next.item.text;
    seen.push(last);
  }
  assert.ok(new Set(seen).size >= 6, '连续点击 10 次须覆盖 >= 6 句不同诗句');

  const barSrc = read('client/src/components/HomePoetryBar.jsx');
  assert.equal(/ROTATE_MS|14_000/.test(barSrc), false, 'HomePoetryBar 不得残留 14s 自动轮播');
  assert.match(barSrc, /pickDailyPoetry/, 'HomePoetryBar 须使用 pickDailyPoetry');
});

check('R355-03: 侧栏会话行悬停操作组具备不透明实底与左侧渐隐过渡遮罩', () => {
  const css = read('client/src/index.css');
  assert.match(css, /--cgui-sidebar-hover-solid:/, '缺少 --cgui-sidebar-hover-solid 实底变量');
  assert.match(css, /\.sidebar-item\s+\[data-cgui="session-actions"\]\s*\{[\s\S]*?background-color:\s*var\(--cgui-session-act-bg\)/, '操作组须设置实底背景');
  assert.match(css, /\.sidebar-item\s+\[data-cgui="session-actions"\]::before\s*\{[\s\S]*?linear-gradient/, '操作组左侧须含渐隐遮罩');
});

check('R355-04: 可批注 Diff 行 .tc-dl.tc-dl-annotatable 使用 3 列网格（auto 18px 1fr）', () => {
  const css = read('client/src/index.css');
  assert.match(css, /\.tc-dl\.tc-dl-annotatable\s*\{\s*grid-template-columns:\s*auto\s+18px\s+1fr\s*;\s*\}/, '缺少 3 列网格定义');
});

check('R355-05: FileChangesPanel applyPendingFocus 展开同文件全部匹配修改', () => {
  const src = read('client/src/components/FileChangesPanel.jsx');
  const fnBlock = src.slice(src.indexOf('const applyPendingFocus'), src.indexOf('window.addEventListener(\'cgui:changes-focus\''));
  assert.match(fnBlock, /list\.filter\(/, 'applyPendingFocus 须用 list.filter 匹配同文件全部条目');
  assert.equal(/list\.find\(/.test(fnBlock), false, 'applyPendingFocus 不应只用 list.find');
});

check('R355-06: ArtifactPreview 页内锚点垫片单行注入（零换行偏移）且绝不放宽沙箱/CSP', () => {
  const src = read('client/src/components/ArtifactPreview.jsx');
  const m = src.match(/const ANCHOR_NAV_SHIM = `([^`]+)`;/);
  assert.ok(m, '缺少 ANCHOR_NAV_SHIM');
  assert.equal(m[1].includes('\n'), false, 'ANCHOR_NAV_SHIM 必须为单行，不得引入换行偏移');
  assert.match(m[1], /getElementById/, '须使用 document.getElementById');
  assert.match(m[1], /getElementsByName/, '须支持 document.getElementsByName');
  assert.equal(/querySelector/.test(m[1]), false, '禁止拼 querySelector');
  assert.match(src, /STORAGE_SHIM \+ ERROR_COLLECTOR \+ ANCHOR_NAV_SHIM \+ code/, 'withShim 与 withStrictDrawerShim 须注入 ANCHOR_NAV_SHIM');
  assert.match(src, /STORAGE_SHIM \+ ERROR_COLLECTOR \+ ANCHOR_NAV_SHIM \+ pickerScript/, 'HTML picker 路径也须注入 ANCHOR_NAV_SHIM');
  const flags = src.match(/const (?:SANDBOX_FLAGS|DRAWER_STRICT_SANDBOX_FLAGS)\s*=\s*'([^']+)'/g) || [];
  assert.ok(flags.length === 2, '须保留两套沙箱标志常量');
  for (const line of flags) {
    assert.equal(/allow-same-origin/i.test(line), false, `沙箱严禁包含 allow-same-origin: ${line}`);
  }
});

check('R355-07: ShowChatAvatarToggle 左侧补齐 14px 前置 User 图标', () => {
  const app = read('client/src/App.jsx');
  const block = app.slice(app.indexOf('function ShowChatAvatarToggle()'), app.indexOf('function ChatModeToggle()'));
  assert.match(block, /<User\s+size=\{14\}/, 'ShowChatAvatarToggle 须在左侧渲染 <User size={14} />');
});

check('R355-08: ChatInput 与首页 composer-fill 均接纳 uploadFiles，ChatInlineMedia 双路径给轻提示', () => {
  const chatInput = read('client/src/components/ChatInput.jsx');
  const app = read('client/src/App.jsx');
  const inlineMedia = read('client/src/components/ChatInlineMedia.jsx');
  assert.match(chatInput, /if \(!t && !fillAttach && !fillChips && !fillUploadFiles\) return;/, 'ChatInput onFill 早退须放行 uploadFiles');
  assert.match(app, /if \(!fillText && !fillAttach && !fillChips && !fillUploadFiles\) return;/, '首页 onFill 早退须放行 uploadFiles');
  assert.match(app, /uploadHomeAttachment\(f\)/, '首页 onFill 须调用 uploadHomeAttachment');
  const quoteBlock = inlineMedia.slice(inlineMedia.indexOf('async function quoteMediaToActiveComposer'), inlineMedia.indexOf('function OutOfWorkspaceMediaCard'));
  const noticeCount = (quoteBlock.match(/showChatLinkNotice\('已引用到输入框',\s*'info'\)/g) || []).length;
  assert.equal(noticeCount, 2, `quoteMediaToActiveComposer 双路径均须调用轻提示，实得 ${noticeCount} 处`);
});

check('R355-09/10/11: 分屏扩屏均分、专开子代理分屏一键关闭与按 sessionId 精确判忙', () => {
  const store = read('client/src/stores/sessionStore.js');
  const sidebar = read('client/src/components/UnifiedSidebar.jsx');
  const app = read('client/src/App.jsx');
  assert.match(store, /setPaneWeightsDim\(next,\s*eq\)/, 'setPaneCount equalWeights 须同步写入 setPaneWeightsDim');
  assert.match(store, /writePaneWeightsForCount\(next,\s*eq\)/, 'setPaneCount equalWeights 须同步写入 writePaneWeightsForCount');
  assert.match(store, /subagentSplitPaneIds/, 'sessionStore 须追踪 subagentSplitPaneIds');
  assert.match(sidebar, /setPaneCount\(paneCount \+ 1,\s*\{\s*equalWeights:\s*true\s*\}\)/, 'UnifiedSidebar handleOpenSplit 须传 equalWeights: true');

  const guardBlock = app.slice(app.indexOf('async function closePaneGuarded'), app.indexOf('function SplitMain('));
  assert.equal(/runningCwds/.test(guardBlock), false, 'closePaneGuarded 不得再按 runningCwds 判忙');
  assert.match(guardBlock, /isSessionLiveRunning/, 'closePaneGuarded 须按 sessionId 调用 isSessionLiveRunning');
  assert.match(guardBlock, /subagentSplitPaneIds/, 'closePaneGuarded 须识别专开子代理分屏直接关闭');
  assert.match(app, /st\.subagentSplitPaneIds\?\.\[curPaneId\][\s\S]{0,120}st\.closePane\(tabIndex\)/, 'SubagentView onBack 须一次性关闭专开子代理分屏');
});

check('R355-12/13/14: 单行思考折叠、向上浮层缓冲区与后台任务整行展开详情', () => {
  const css = read('client/src/index.css');
  const tb = read('client/src/components/TurnBubble.jsx');
  const sm = read('client/src/components/SessionMonitorDrawer.jsx');

  const clampBlock = css.match(/\.cgui-thinking-clamp\s*\{[^}]+\}/)?.[0] || '';
  assert.match(clampBlock, /-webkit-line-clamp:\s*1\s*;/, '.cgui-thinking-clamp 须单行截断');
  assert.equal(/mask-image/.test(clampBlock), false, '.cgui-thinking-clamp 须移除多行底部渐变遮罩');
  assert.match(tb, /onClick=\{handleToggle\}/, 'TimelineThinkingBlock 须支持直接点击思考文本切换展开/收起');

  const stackBlock = css.match(/\.cgui-upward-drawer-stack\s*\{[^}]+\}/)?.[0] || '';
  assert.match(stackBlock, /left:\s*-16px\s*;/, 'upward-drawer-stack 须设透明左右阴影缓冲区');
  assert.match(stackBlock, /pointer-events:\s*none\s*;/, 'upward-drawer-stack 缓冲区须透传指针');
  const stackChildBlock = css.match(/\.cgui-upward-drawer-stack\s*>\s*\*\s*\{[^}]+\}/)?.[0] || '';
  assert.match(stackChildBlock, /pointer-events:\s*auto\s*;/, 'upward-drawer-stack 直接子卡片须恢复 pointer-events: auto');

  assert.match(sm, /aria-expanded=\{logOpen\}/, 'BgCommandRow 行头须带 aria-expanded');
  assert.match(sm, /暂无独立日志文件/, 'BgCommandRow 无 outputPath 展开时须展示清晰提示');
  assert.match(sm, /e\.stopPropagation\(\);\s*\n\s*handleKill\(\)/, '终止按钮须阻止事件冒泡');
});

console.log(`\ncheck-r355-ui-fixes: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
