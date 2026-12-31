#!/usr/bin/env node
// r275/r300/r303 Phase 1: 15 面板元数据、窄窗无损退让、扩大主区互斥、相邻两屏均分与 3 个 localStorage 键强校验单测
// node tests/unit/check-r275-layout-budget.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BUILTIN_BROWSER_UI_ENABLED,
  PANEL_MAP_ORDER,
  TOOL_PANEL_IDS,
  CANVAS_PANEL_IDS,
  SETTINGS_SHORTCUT_IDS,
  DEFAULT_PINNED_PANELS,
  EXPANDABLE_PANEL_IDS,
  MAX_PINNED_PANELS,
  PANEL_META,
  PANE_MIN_WIDTH_PX,
  MIN_COMFORTABLE_PANE_PX,
  HYSTERESIS_PX,
  OVERLAY_GUTTER_PX,
  MIN_OVERLAY_W,
  MIN_PANEL_WIDTH,
  MAX_PANEL_WIDTH,
  DEFAULT_RIGHT_PANEL_WIDTH,
  STORAGE_KEY_PINNED_PANELS,
  STORAGE_KEY_PINNED_PANELS_SCHEMA,
  PINNED_PANELS_SCHEMA_VERSION,
  STORAGE_KEY_PANEL_WIDTHS,
  STORAGE_KEY_LEGACY_RIGHT_WIDTH,
  STORAGE_KEY_PANE_WEIGHTS,
  isProjectScopedPanel,
  canExpandPanelToMain,
  getDefaultPanelWidth,
  clampPanelWidth,
  formatPanelShortcut,
  selectVisiblePaneIndices,
  computeLayoutBudget,
  equalizeAdjacentPaneWeights,
  sanitizePinnedPanels,
  readPinnedPanels,
  writePinnedPanels,
  sanitizePanelWidths,
  readPanelWidths,
  writePanelWidths,
  readUnifiedRightPanelWidth,
  writeUnifiedRightPanelWidth,
  sanitizePaneWeightsMap,
  readPaneWeightsForCount,
  writePaneWeightsForCount,
} from '../../client/src/utils/layoutBudget.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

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

function makeMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
  };
}

check('1. 17 面板元数据静态表与 App.jsx PANEL_MAP 键序、工具白名单及默认常驻项完全一致', () => {
  const expectedCanvasPanels = BUILTIN_BROWSER_UI_ENABLED
    ? ['files', 'automations', 'browser', 'term', 'changes', 'artifacts', 'image']
    : ['files', 'automations', 'term', 'changes', 'artifacts', 'image'];
  const expectedDefaultPinned = BUILTIN_BROWSER_UI_ENABLED
    ? ['files', 'automations', 'browser']
    : ['files', 'automations'];

  assert.equal(PANEL_MAP_ORDER.length, 17);
  assert.equal(TOOL_PANEL_IDS.length, expectedCanvasPanels.length + SETTINGS_SHORTCUT_IDS.length);
  assert.equal(MAX_PINNED_PANELS, 12);
  assert.deepEqual([...CANVAS_PANEL_IDS], expectedCanvasPanels);
  assert.deepEqual([...SETTINGS_SHORTCUT_IDS], ['extensions', 'usage', 'agents', 'memory', 'processes']);
  assert.deepEqual([...TOOL_PANEL_IDS], [...CANVAS_PANEL_IDS, ...SETTINGS_SHORTCUT_IDS]);
  assert.ok(!TOOL_PANEL_IDS.includes('settings'), 'TOOL_PANEL_IDS 不得包含 settings');
  assert.ok(!TOOL_PANEL_IDS.includes('mcp'), 'r352 M4: mcp/skills/market 已合并入 extensions');
  assert.ok(!TOOL_PANEL_IDS.includes('preview'), 'r338 已将独立 preview 合并入统一 browser');
  assert.equal(TOOL_PANEL_IDS.includes('browser'), BUILTIN_BROWSER_UI_ENABLED);
  assert.deepEqual([...DEFAULT_PINNED_PANELS], expectedDefaultPinned);

  const appSrc = readFileSync(join(ROOT, 'client/src/App.jsx'), 'utf8');
  const m = appSrc.match(/const PANEL_MAP = \{([\s\S]*?)\n\};/);
  assert.ok(m, 'App.jsx 中应能定位 PANEL_MAP');
  const appKeys = [...m[1].matchAll(/^\s{2}([a-z]+):\s*\{/gm)].map((x) => x[1]);
  assert.deepEqual([...PANEL_MAP_ORDER], appKeys, 'PANEL_MAP_ORDER 必须与 App.jsx PANEL_MAP 键序一字不差');

  const projectPanels = PANEL_MAP_ORDER.filter((id) => isProjectScopedPanel(id));
  const globalPanels = PANEL_MAP_ORDER.filter((id) => !isProjectScopedPanel(id));
  assert.deepEqual(projectPanels, ['files', 'term', 'changes', 'monitor', 'mcp', 'memory', 'artifacts']);
  assert.deepEqual(globalPanels, ['agents', 'usage', 'processes', 'skills', 'image', 'market', 'automations', 'browser', 'extensions', 'settings']);

  assert.equal(getDefaultPanelWidth('files'), 300);
  assert.equal(getDefaultPanelWidth('term'), 410);
  assert.equal(getDefaultPanelWidth('changes'), 430);
  assert.equal(getDefaultPanelWidth('automations'), 380);
  assert.equal(getDefaultPanelWidth('artifacts'), 460);
  assert.equal(getDefaultPanelWidth('browser'), 460);
  assert.equal(getDefaultPanelWidth('settings'), 350);
  assert.equal(canExpandPanelToMain('term'), true);
  assert.equal(canExpandPanelToMain('changes'), true);
  assert.equal(canExpandPanelToMain('artifacts'), true);
  assert.equal(canExpandPanelToMain('browser'), BUILTIN_BROWSER_UI_ENABLED);
  assert.equal(canExpandPanelToMain('files'), false);
  assert.equal(canExpandPanelToMain('automations'), false);

  assert.equal(formatPanelShortcut('files', true), '⌘1');
  assert.equal(formatPanelShortcut('files', false), 'Ctrl+1');
  assert.equal(formatPanelShortcut('settings', true), '⌘,');
  assert.equal(formatPanelShortcut('memory', true), '');
  assert.equal(formatPanelShortcut('automations', true), '');
  assert.equal(formatPanelShortcut('artifacts', true), '');
  assert.equal(formatPanelShortcut('browser', true), '');
  assert.equal(PANEL_META.files.navLabel, '文件');
  assert.equal(PANEL_META.automations.navLabel, '自动化');
  assert.equal(PANEL_META.term.navLabel, '终端');
  assert.equal(PANEL_META.changes.navLabel, '审查');
  assert.equal(PANEL_META.browser.navLabel, '浏览器');
  assert.equal(PANEL_META.artifacts.navLabel, '产物');
  assert.equal(PANEL_META.artifacts.shortLabel, '产物');
  assert.equal(PANEL_META.image.navLabel, '生图');
  assert.equal(PANEL_META.extensions.navLabel, '扩展');
  assert.equal(PANEL_META.settings.shortLabel, '设置');
  for (const id of TOOL_PANEL_IDS) {
    assert.ok(PANEL_META[id]?.navLabel && typeof PANEL_META[id].navLabel === 'string', `${id} 须配置完整 navLabel`);
  }
});

check('2. 扩大主区与窄窗浮动/折叠严格互斥，且仅 EXPANDABLE_PANEL_IDS 允许扩大', () => {
  for (const id of EXPANDABLE_PANEL_IDS) {
    const res = computeLayoutBudget({
      stageWidth: 720,
      rightOpen: true,
      rightPanelId: id,
      rightWidth: 420,
      panelExpandedToMain: true,
      paneCount: 3,
      activeTabIndex: 1,
      prevRightOverlay: true,
      prevFoldedTabs: true,
      prevMaxVisiblePanes: 1,
    });
    assert.deepEqual(res, {
      expanded: true,
      rightOverlay: false,
      foldedTabs: false,
      maxVisiblePanes: 0,
      visiblePaneIndices: [],
      rightRenderWidth: 720,
    });
  }
  if (!BUILTIN_BROWSER_UI_ENABLED) {
    const browserBlocked = computeLayoutBudget({
      stageWidth: 720,
      rightOpen: true,
      rightPanelId: 'browser',
      rightWidth: 420,
      panelExpandedToMain: true,
      paneCount: 2,
      activeTabIndex: 0,
    });
    assert.equal(browserBlocked.expanded, false, '隐藏内置浏览器 UI 时 browser 不得进入扩大态');
  }

  // 非支持面板（如 files）即使传 panelExpandedToMain=true 也不得进入扩大态
  const nonExpandableDocked = computeLayoutBudget({
    stageWidth: 720,
    rightOpen: true,
    rightPanelId: 'files',
    rightWidth: 340,
    panelExpandedToMain: true,
    paneCount: 2,
    activeTabIndex: 0,
  });
  assert.equal(nonExpandableDocked.expanded, false);
  assert.equal(nonExpandableDocked.rightOverlay, false, '单屏基准 720 - 341 = 379 >= 288 应保持停靠');

  const nonExpandableNarrow = computeLayoutBudget({
    stageWidth: 600,
    rightOpen: true,
    rightPanelId: 'files',
    rightWidth: 340,
    panelExpandedToMain: true,
    paneCount: 2,
    activeTabIndex: 0,
  });
  assert.equal(nonExpandableNarrow.expanded, false);
  assert.equal(nonExpandableNarrow.rightOverlay, true, '极端窄窗 600 - 341 = 259 < 288 应回落浮动');
});

check('3. 浮动层宽上限遵循 min(rightWidth, max(260, stageWidth - 16))', () => {
  // 宽面板 500px，但 stageWidth 仅 360px -> max(260, 344) = 344 -> min(500, 344) = 344
  const narrow = computeLayoutBudget({
    stageWidth: 360,
    rightOpen: true,
    rightPanelId: 'changes',
    rightWidth: 500,
    paneCount: 1,
  });
  assert.equal(narrow.rightOverlay, true);
  assert.equal(narrow.rightRenderWidth, 360 - OVERLAY_GUTTER_PX);

  // 极端窄 stageWidth = 240 -> max(260, 224) = 260 -> min(380, 260) = 260
  const tiny = computeLayoutBudget({
    stageWidth: 240,
    rightOpen: true,
    rightPanelId: 'changes',
    rightWidth: 380,
    paneCount: 1,
  });
  assert.equal(tiny.rightOverlay, true);
  assert.equal(tiny.rightRenderWidth, MIN_OVERLAY_W);

  // stageWidth 足够容下浮动面板时保留记忆宽
  const mid = computeLayoutBudget({
    stageWidth: 700,
    rightOpen: true,
    rightPanelId: 'changes',
    rightWidth: 430,
    paneCount: 2,
  });
  assert.equal(mid.rightOverlay, true);
  assert.equal(mid.rightRenderWidth, 430);
});

check('4. 停靠 ↔ 浮动覆盖层按单屏基准 20px 滞回防抖准确（多分屏不被迫浮起遮挡）', () => {
  assert.equal(MIN_COMFORTABLE_PANE_PX, 288, '舒适分屏最小宽应为 288px');
  assert.equal(MIN_COMFORTABLE_PANE_PX, PANE_MIN_WIDTH_PX, 'MIN_COMFORTABLE_PANE_PX 与 PANE_MIN_WIDTH_PX 必须同源零裂口');
  // r294：按至少保留 1 个舒适窗格宽判定停靠，need = 288; rightWidth = 340 -> 停靠需 stageWidth >= 288 + 341 = 629
  const rightWidth = 340;
  const dockThreshold = MIN_COMFORTABLE_PANE_PX + rightWidth + 1; // 629

  // 6 屏在常规宽度下（如 900px）打开右侧面板依然稳稳停靠，不浮起遮挡分屏
  const sixPanesDocked = computeLayoutBudget({
    stageWidth: 900,
    rightOpen: true,
    rightPanelId: 'files',
    rightWidth,
    paneCount: 6,
    prevRightOverlay: false,
  });
  assert.equal(sixPanesDocked.rightOverlay, false);
  assert.equal(sixPanesDocked.rightRenderWidth, rightWidth);

  // 从停靠态缩到 628 (< 629) -> 立刻切浮动
  const enterOverlay = computeLayoutBudget({
    stageWidth: dockThreshold - 1,
    rightOpen: true,
    rightPanelId: 'files',
    rightWidth,
    paneCount: 6,
    prevRightOverlay: false,
  });
  assert.equal(enterOverlay.rightOverlay, true);

  // 在滞回带内（629 .. 648）保持浮动不回弹闪烁
  const inHysteresis = computeLayoutBudget({
    stageWidth: dockThreshold + HYSTERESIS_PX - 1,
    rightOpen: true,
    rightPanelId: 'files',
    rightWidth,
    paneCount: 6,
    prevRightOverlay: true,
  });
  assert.equal(inHysteresis.rightOverlay, true);

  // 超过 +20px（649）恢复停靠
  const exitOverlay = computeLayoutBudget({
    stageWidth: dockThreshold + HYSTERESIS_PX,
    rightOpen: true,
    rightPanelId: 'files',
    rightWidth,
    paneCount: 6,
    prevRightOverlay: true,
  });
  assert.equal(exitOverlay.rightOverlay, false);
  assert.equal(exitOverlay.rightRenderWidth, rightWidth);
});

check('5. r294 分屏永不折叠隐藏，1..6 屏均全部可见供中间区横向滚动', () => {
  for (let paneCount = 1; paneCount <= 6; paneCount += 1) {
    const res = computeLayoutBudget({
      stageWidth: 320,
      rightOpen: true,
      rightPanelId: 'files',
      rightWidth: 300,
      paneCount,
      activeTabIndex: paneCount - 1,
      prevFoldedTabs: true,
      prevMaxVisiblePanes: 1,
    });
    assert.equal(res.foldedTabs, false, `${paneCount} 屏下不应折叠成标题栏标签`);
    assert.equal(res.maxVisiblePanes, paneCount);
    assert.deepEqual(res.visiblePaneIndices, Array.from({ length: paneCount }, (_, i) => i));
  }

  // 常规宽度 6 屏 + 右侧停靠，同样保持全部 6 屏可见且不折叠
  const desktopSix = computeLayoutBudget({
    stageWidth: 1000,
    rightOpen: true,
    rightPanelId: 'files',
    rightWidth: 300,
    paneCount: 6,
    activeTabIndex: 0,
  });
  assert.equal(desktopSix.rightOverlay, false);
  assert.equal(desktopSix.foldedTabs, false);
  assert.equal(desktopSix.maxVisiblePanes, 6);
  assert.deepEqual(desktopSix.visiblePaneIndices, [0, 1, 2, 3, 4, 5]);
});

check('6. 确定性选窗：activeTabIndex 必留 + recentPaneOrder 优先 + 同距优先右侧 + 原索引升序', () => {
  // active=1，recent=[3, 0]，取 2 个 -> 选 1 和 3，按升序输出 [1, 3]
  assert.deepEqual(selectVisiblePaneIndices(4, 2, 1, [3, 0]), [1, 3]);
  // active=1，无 recent，取 2 个 -> 0 和 2 距 active 均为 1，同距优先右侧 2 -> [1, 2]
  assert.deepEqual(selectVisiblePaneIndices(4, 2, 1, []), [1, 2]);
  // recent 含越界/重复/非法项时安全忽略并补齐
  assert.deepEqual(selectVisiblePaneIndices(5, 3, 2, [99, -1, 2, 0, 'bad', 0]), [0, 2, 3]);
  // 限 1 屏时只留 active
  assert.deepEqual(selectVisiblePaneIndices(3, 1, 2, [0, 1]), [2]);
});

check('7. equalizeAdjacentPaneWeights 仅均分相邻两屏，第 3+ 屏纹丝不动且不改原数组', () => {
  const orig = [0.6, 1.4, 1.0, 2.0];
  const res = equalizeAdjacentPaneWeights(orig, 0);
  assert.deepEqual(res, [1.0, 1.0, 1.0, 2.0]);
  assert.deepEqual(orig, [0.6, 1.4, 1.0, 2.0], '原数组不得被就地修改');

  const res2 = equalizeAdjacentPaneWeights([0.5, 0.9, 1.6], 1);
  assert.equal(res2[0], 0.5, '第 1 屏权重不得改动');
  assert.equal(res2[1], 1.25);
  assert.equal(res2[2], 1.25);

  // 越界/非法索引返回安全副本
  assert.deepEqual(equalizeAdjacentPaneWeights([1, 2, 3], 2), [1, 2, 3]);
  assert.deepEqual(equalizeAdjacentPaneWeights([1, 2, 3], -1), [1, 2, 3]);
});

check('8. cgui-pinned-panels 12 项白名单、去重归一、r352-v1 schema 迁移、支持 0–12 全部固定、允许合法 []', () => {
  // 缺失与畸形 JSON/非数组 -> 回退默认 3 项
  assert.deepEqual(readPinnedPanels(makeMemoryStorage()), [...DEFAULT_PINNED_PANELS]);
  assert.deepEqual(readPinnedPanels(makeMemoryStorage({ [STORAGE_KEY_PINNED_PANELS]: '{bad' })), [...DEFAULT_PINNED_PANELS]);
  assert.deepEqual(readPinnedPanels(makeMemoryStorage({ [STORAGE_KEY_PINNED_PANELS]: '{"a":1}' })), [...DEFAULT_PINNED_PANELS]);

  // 合法 0 格 [] 不得被回退覆盖
  assert.deepEqual(readPinnedPanels(makeMemoryStorage({ [STORAGE_KEY_PINNED_PANELS]: '[]' })), []);

  // 老偏好迁移：mcp/skills/market -> extensions 去重，preview -> browser，r349 默认 4 项迁至 r352 默认 3 项
  const legacyExt = makeMemoryStorage({ [STORAGE_KEY_PINNED_PANELS]: '["mcp","skills","market"]' });
  assert.deepEqual(readPinnedPanels(legacyExt), ['extensions']);
  assert.equal(legacyExt.getItem(STORAGE_KEY_PINNED_PANELS), JSON.stringify(['extensions']));
  assert.equal(legacyExt.getItem(STORAGE_KEY_PINNED_PANELS_SCHEMA), PINNED_PANELS_SCHEMA_VERSION);

  const legacyR349Default = makeMemoryStorage({ [STORAGE_KEY_PINNED_PANELS]: '["files","term","changes","browser"]' });
  assert.deepEqual(readPinnedPanels(legacyR349Default), [...DEFAULT_PINNED_PANELS]);
  assert.equal(legacyR349Default.getItem(STORAGE_KEY_PINNED_PANELS_SCHEMA), PINNED_PANELS_SCHEMA_VERSION);

  // 已写 schema 后，用户主动固定 4 项按开关清洗/保留
  const explicit4 = makeMemoryStorage({
    [STORAGE_KEY_PINNED_PANELS]: '["files","term","changes","browser"]',
    [STORAGE_KEY_PINNED_PANELS_SCHEMA]: PINNED_PANELS_SCHEMA_VERSION,
  });
  assert.deepEqual(
    readPinnedPanels(explicit4),
    BUILTIN_BROWSER_UI_ENABLED ? ['files', 'term', 'changes', 'browser'] : ['files', 'term', 'changes'],
  );

  const mixed = makeMemoryStorage({ [STORAGE_KEY_PINNED_PANELS]: '["files","mcp"]' });
  assert.deepEqual(readPinnedPanels(mixed), ['files', 'extensions']);
  assert.equal(mixed.getItem(STORAGE_KEY_PINNED_PANELS), JSON.stringify(['files', 'extensions']));

  assert.deepEqual(
    sanitizePinnedPanels(['settings', 'files', 'unknown', 123, 'files', 'term', 'changes', 'usage', 'mcp', 'preview']),
    BUILTIN_BROWSER_UI_ENABLED
      ? ['files', 'term', 'changes', 'usage', 'extensions', 'browser']
      : ['files', 'term', 'changes', 'usage', 'extensions'],
  );
  assert.deepEqual(
    sanitizePinnedPanels([...TOOL_PANEL_IDS, 'settings', 'files']),
    [...TOOL_PANEL_IDS],
  );

  const st = makeMemoryStorage();
  writePinnedPanels(['term', 'settings', 'term', 'changes', 'files', 'mcp', 'image'], st);
  assert.deepEqual(readPinnedPanels(st), ['term', 'changes', 'files', 'extensions', 'image']);
});

check('9. cgui-panel-widths 强校验：防原型污染、白名单、clamp [260, 840] 与首次回落旧键', () => {
  assert.equal(MIN_PANEL_WIDTH, 260);
  assert.equal(MAX_PANEL_WIDTH, 840);
  assert.equal(DEFAULT_RIGHT_PANEL_WIDTH, 360);
  const raw = JSON.parse('{"__proto__":{"polluted":1},"constructor":400,"prototype":400,"evil":350,"files":120,"term":999,"changes":430,"mcp":"400","usage":null}');
  const clean = sanitizePanelWidths(raw);
  assert.equal(Object.getPrototypeOf(clean), null, '必须返回 Object.create(null) 无原型对象');
  assert.equal(({}).polluted, undefined, '全局 Object.prototype 不得被污染');
  assert.equal('__proto__' in clean, false);
  assert.equal('constructor' in clean, false);
  assert.equal('prototype' in clean, false);
  assert.equal('evil' in clean, false);
  assert.equal('mcp' in clean, false);
  assert.equal('usage' in clean, false);
  assert.equal(clean.files, MIN_PANEL_WIDTH);
  assert.equal(clean.term, MAX_PANEL_WIDTH);
  assert.equal(clean.changes, 430);

  // 首次为空时回落旧单键 cgui-right-panel-width 并 clamp
  const legacyStore = makeMemoryStorage({ [STORAGE_KEY_LEGACY_RIGHT_WIDTH]: '480' });
  const migrated = readPanelWidths(legacyStore);
  assert.equal(Object.getPrototypeOf(migrated), null);
  assert.equal(migrated.files, 480);
  assert.equal(migrated.changes, 480);

  const legacyClamped = readPanelWidths(makeMemoryStorage({ [STORAGE_KEY_LEGACY_RIGHT_WIDTH]: '900' }));
  assert.equal(legacyClamped.files, MAX_PANEL_WIDTH);

  // 写入后优先读新键，不再回落旧键
  writePanelWidths({ files: 310, term: 450 }, legacyStore);
  const afterWrite = readPanelWidths(legacyStore);
  assert.equal(afterWrite.files, 310);
  assert.equal(afterWrite.term, 450);
  assert.equal(afterWrite.changes, undefined);
});

check('10. cgui-pane-weights 强校验：防原型污染、键白名单、长度/正数校验与归一化', () => {
  const raw = JSON.parse('{"__proto__":[1,1],"1":[1],"7":[1,1,1,1,1,1,1],"2":[2,6],"3":[1,1],"4":[1,0.01,1,1],"5":[1,2,3,4,null]}');
  const clean = sanitizePaneWeightsMap(raw);
  assert.equal(Object.getPrototypeOf(clean), null);
  assert.equal('__proto__' in clean, false);
  assert.equal('1' in clean, false);
  assert.equal('7' in clean, false);
  assert.equal('3' in clean, false, '长度不符应丢弃');
  assert.equal('4' in clean, false, '存在 <= 0.05 项应丢弃');
  assert.equal('5' in clean, false, '存在非数字项应丢弃');

  // [2, 6] 归一化到总和 = 2 -> [0.5, 1.5]
  assert.deepEqual(clean['2'], [0.5, 1.5]);

  const st = makeMemoryStorage({ [STORAGE_KEY_PANE_WEIGHTS]: '{"3":[1,2,3]}' });
  const w3 = readPaneWeightsForCount(3, st);
  assert.deepEqual(w3, [0.5, 1, 1.5]);
  // 缺失键回退等分
  assert.deepEqual(readPaneWeightsForCount(4, st), [1, 1, 1, 1]);

  // 写非法权重回退等分
  assert.deepEqual(writePaneWeightsForCount(3, [1, -1, 1], st), [1, 1, 1]);

  // 畸形极端比例 [0.06, 1e100] 虽各项 > 0.05，但归一化后首项远低于 0.05，必须被拦截丢弃
  const extremeClean = sanitizePaneWeightsMap({ 2: [0.06, 1e100] });
  assert.equal('2' in extremeClean, false, '归一化后存在 < 0.05 项的极端比例必须丢弃');
  assert.deepEqual(writePaneWeightsForCount(2, [0.06, 1e100], st), [1, 1], '极端畸形比例应回退等分');
});

check('11. r286 统一右侧面板宽度读写与平滑迁移：放宽上限至 840、默认 360、双键一次性迁移与严格 clamp', () => {
  // clampPanelWidth 严格排除 null / '' / 空白串 / boolean，避免被 Number() 误算成 0 后 clamp 为 260
  assert.equal(clampPanelWidth(null), DEFAULT_RIGHT_PANEL_WIDTH);
  assert.equal(clampPanelWidth(null, 420), 420);
  assert.equal(clampPanelWidth(undefined), DEFAULT_RIGHT_PANEL_WIDTH);
  assert.equal(clampPanelWidth(''), DEFAULT_RIGHT_PANEL_WIDTH);
  assert.equal(clampPanelWidth('   ', 450), 450);
  assert.equal(clampPanelWidth(true), DEFAULT_RIGHT_PANEL_WIDTH);
  assert.equal(clampPanelWidth(false, 410), 410);
  assert.equal(clampPanelWidth('520'), 520);

  // 空存储返回统一默认宽 360
  assert.equal(readUnifiedRightPanelWidth(makeMemoryStorage()), DEFAULT_RIGHT_PANEL_WIDTH);

  // 仅 cgui-right-panel-width 存在有效值时直接使用并 clamp 至 [260, 840]
  assert.equal(
    readUnifiedRightPanelWidth(makeMemoryStorage({ [STORAGE_KEY_LEGACY_RIGHT_WIDTH]: '760' })),
    760,
  );
  assert.equal(
    readUnifiedRightPanelWidth(makeMemoryStorage({ [STORAGE_KEY_LEGACY_RIGHT_WIDTH]: '1200' })),
    840,
  );
  assert.equal(
    readUnifiedRightPanelWidth(makeMemoryStorage({ [STORAGE_KEY_LEGACY_RIGHT_WIDTH]: '100' })),
    260,
  );

  // pre-r275 → r275 → r286/r338 双键并存时：优先迁移 cgui-panel-widths 并保留清洗后的有效 map（支持 preview→browser 无损迁移），写入统一宽后才清除旧 map
  const dualStore = makeMemoryStorage({
    [STORAGE_KEY_LEGACY_RIGHT_WIDTH]: '340',
    [STORAGE_KEY_PANEL_WIDTHS]: JSON.stringify({ files: 300, changes: 560 }),
  });
  assert.equal(readUnifiedRightPanelWidth(dualStore), 560);
  assert.equal(dualStore.getItem(STORAGE_KEY_LEGACY_RIGHT_WIDTH), '560');
  assert.deepEqual(JSON.parse(dualStore.getItem(STORAGE_KEY_PANEL_WIDTHS)), { files: 300, changes: 560 });
  assert.equal(readUnifiedRightPanelWidth(dualStore), 560);
  assert.equal(writeUnifiedRightPanelWidth(480, dualStore), 480);
  assert.equal(dualStore.getItem(STORAGE_KEY_PANEL_WIDTHS), null);
  assert.equal(readUnifiedRightPanelWidth(dualStore), 480);

  // 双键并存但旧 map 为空或损坏时：清理残留旧 map，回退读取有效 cgui-right-panel-width
  const brokenMapWithLegacy = makeMemoryStorage({
    [STORAGE_KEY_LEGACY_RIGHT_WIDTH]: '510',
    [STORAGE_KEY_PANEL_WIDTHS]: '{broken',
  });
  assert.equal(readUnifiedRightPanelWidth(brokenMapWithLegacy), 510);
  assert.equal(brokenMapWithLegacy.getItem(STORAGE_KEY_PANEL_WIDTHS), null);

  const emptyMapWithLegacy = makeMemoryStorage({
    [STORAGE_KEY_LEGACY_RIGHT_WIDTH]: '490',
    [STORAGE_KEY_PANEL_WIDTHS]: '{}',
  });
  assert.equal(readUnifiedRightPanelWidth(emptyMapWithLegacy), 490);
  assert.equal(emptyMapWithLegacy.getItem(STORAGE_KEY_PANEL_WIDTHS), null);

  // 单键无效或缺失时迁移旧 cgui-panel-widths（单值、多值优先用户拖过值、越界 clamp）
  assert.equal(
    readUnifiedRightPanelWidth(makeMemoryStorage({
      [STORAGE_KEY_LEGACY_RIGHT_WIDTH]: 'bad',
      [STORAGE_KEY_PANEL_WIDTHS]: JSON.stringify({ changes: 560 }),
    })),
    560,
  );
  assert.equal(
    readUnifiedRightPanelWidth(makeMemoryStorage({
      [STORAGE_KEY_PANEL_WIDTHS]: JSON.stringify({ files: 280 }),
    })),
    280,
  );
  assert.equal(
    readUnifiedRightPanelWidth(makeMemoryStorage({
      [STORAGE_KEY_PANEL_WIDTHS]: JSON.stringify({ files: 300, term: 680 }),
    })),
    680,
  );
  assert.equal(
    readUnifiedRightPanelWidth(makeMemoryStorage({
      [STORAGE_KEY_PANEL_WIDTHS]: JSON.stringify({ term: 1000 }),
    })),
    840,
  );
  // 旧键损坏或为空对象且无有效单键时回退 360
  assert.equal(
    readUnifiedRightPanelWidth(makeMemoryStorage({ [STORAGE_KEY_PANEL_WIDTHS]: '{broken' })),
    360,
  );
  assert.equal(
    readUnifiedRightPanelWidth(makeMemoryStorage({ [STORAGE_KEY_PANEL_WIDTHS]: '{}' })),
    360,
  );

  // writeUnifiedRightPanelWidth 落盘至 cgui-right-panel-width 并同步清除残留旧 cgui-panel-widths
  const st = makeMemoryStorage({
    [STORAGE_KEY_PANEL_WIDTHS]: JSON.stringify({ files: 300, changes: 500 }),
  });
  assert.equal(writeUnifiedRightPanelWidth(780, st), 780);
  assert.equal(st.getItem(STORAGE_KEY_LEGACY_RIGHT_WIDTH), '780');
  assert.equal(st.getItem(STORAGE_KEY_PANEL_WIDTHS), null, '写入统一宽时应清除残留旧 map');
  assert.equal(readUnifiedRightPanelWidth(st), 780);
  assert.equal(writeUnifiedRightPanelWidth(999, st), 840);
  assert.equal(writeUnifiedRightPanelWidth(120, st), 260);
  assert.equal(writeUnifiedRightPanelWidth(Number.NaN, st), 360);
  assert.equal(writeUnifiedRightPanelWidth(null, st), 360);
});

console.log(`\ncheck-r275-layout-budget: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
