#!/usr/bin/env node
// R44 / r275 / r300 版式 C: 13 功能面板清单（含 processes、automations）统一迁入左栏 SidebarQuickPanels + 底栏独立设置入口，
// 同时完整保留 PANEL_MAP 键序（Cmd/Ctrl+7 直达进程面板）、PANEL_SHORT 短名、设置页内嵌 ProcessPanel 与索引。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { PANEL_MAP_ORDER, TOOL_PANEL_IDS } from '../../client/src/utils/layoutBudget.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf-8');
const app = read('client/src/App.jsx');
const sidebarPanels = read('client/src/components/SidebarQuickPanels.jsx');
const settings = read('client/src/components/SettingsPanel.jsx');
const procPanel = read('client/src/components/ProcessPanel.jsx');

// ① r275/r300 版式 C：旧右侧常驻竖轨 RAIL_PANEL_IDS / RightPanelRail 已删除；
//    13 功能面板清单 TOOL_PANEL_IDS 含 processes 与 automations 且硬排除 settings（settings 为底栏独立入口），
//    每项在 App.jsx PANEL_MAP 中均有定义。
assert.ok(!/const RAIL_PANEL_IDS\b/.test(app), '旧右侧竖轨 RAIL_PANEL_IDS 已删除');
assert.ok(!/function RightPanelRail\b/.test(app), '旧右侧竖轨 RightPanelRail 已删除');
assert.equal(TOOL_PANEL_IDS.length, 15, `15 功能面板清单长度须为 15(实际 ${TOOL_PANEL_IDS.length})`);
assert.ok(TOOL_PANEL_IDS.includes('processes'), '15 功能面板清单须包含 processes');
assert.ok(TOOL_PANEL_IDS.includes('automations'), '15 功能面板清单须包含 automations');
assert.ok(TOOL_PANEL_IDS.includes('artifacts'), '15 功能面板清单须包含 artifacts');
assert.ok(!TOOL_PANEL_IDS.includes('preview'), 'r338 已将独立 preview 合并入统一 browser');
assert.ok(TOOL_PANEL_IDS.includes('browser'), '15 功能面板清单须包含统一 browser');
assert.ok(!TOOL_PANEL_IDS.includes('settings'), '15 功能面板清单不得包含底栏独立入口 settings');
assert.ok(sidebarPanels.includes('TOOL_PANEL_IDS'), 'SidebarQuickPanels 消费 TOOL_PANEL_IDS');
assert.ok(sidebarPanels.includes('data-cgui="settings-btn"'), 'SidebarQuickPanels 独立渲染底栏 settings-btn');
for (const id of PANEL_MAP_ORDER) {
  assert.ok(new RegExp(`\\n  ${id}: \\{ label:`).test(app), `PANEL_MAP_ORDER 的 ${id} 在 PANEL_MAP 有定义`);
}

// ② PANEL_MAP 原始键序与 processes 条目保留 —— 快捷键按 PANEL_MAP 顺序取，processes 保持第 7 项（Cmd/Ctrl+7）
const panelMapMatch = app.match(/const PANEL_MAP = \{([\s\S]*?)\n\};/);
assert.ok(panelMapMatch, 'PANEL_MAP 定义存在');
const panelMapKeys = [...panelMapMatch[1].matchAll(/\n  ([a-z]+): \{ label:/g)].map((m) => m[1]);
assert.deepEqual(panelMapKeys, [...PANEL_MAP_ORDER], 'PANEL_MAP 键序与 PANEL_MAP_ORDER 完全一致（Cmd/Ctrl+1..9/0 不错位）');
assert.equal(panelMapKeys[6], 'processes', 'processes 仍位于第 7 项（Cmd/Ctrl+7 不变）');
assert.ok(/processes: \{ label: '进程管理 \/ 停止', icon: \w+, component: ProcessPanel \}/.test(app),
  'PANEL_MAP 的 processes 条目必须保留(Cmd/Ctrl+7 与手机菜单都按它取)');
assert.ok(/processes: '进程'/.test(app), 'PANEL_SHORT 的 processes 短名必须保留(面板身上仍要显示)');

// ③ 设置页内嵌同一组件(带 embedded 走宿主布局),不是复制一份列表
assert.ok(/import \{ ProcessPanel \} from '\.\/ProcessPanel\.jsx'/.test(settings), '设置页必须复用 ProcessPanel 组件');
assert.ok(/<ProcessPanel embedded \/>/.test(settings), '设置页内嵌 ProcessPanel 必须走 embedded(否则双写 padding/滚动容器)');
assert.ok(/export function ProcessPanel\(\{ embedded = false \}\)/.test(procPanel),
  'ProcessPanel 要留 embedded 开关,且默认 false(面板坞里行为一字不变)');

// ④ 设置搜索索引
assert.ok(/\{ id: 'set-processes', tab: 'advanced', title: '进程管理 \/ 停止'/.test(settings),
  '进程管理必须登记进 SETTINGS_INDEX(否则设置搜索框搜不到)');

console.log('R44/r275/r300 进程入口与 13 功能面板清单审计通过(13 功能面板含 processes + automations + 底栏独立设置 + PANEL_MAP/Cmd+7/设置内嵌保留)');
