#!/usr/bin/env node
// 单测:r27 侧栏启动补拉 + isSelected 恒真加固。
// 症状(用户实证):冷启动后只有上次聚焦项目的会话组被拉取,其他已展开组永远转圈,
// 只能手动折叠再展开(toggleProject 里有补拉,启动路径没有)。
// 根因:水合的 expandedProjects 在启动路径没有任何一脚 fetchSessionsForPanel;
// watcher 只在 cgui:sessions-changed / cgui:ws-reconnected 后跑,而首连不发 reconnected。
// 哨兵(验证过红):删掉启动补拉 effect → t1 红;isSelected 退回裸等式 → t2 红。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../../client/src/components/UnifiedSidebar.jsx', import.meta.url), 'utf8');

// t1 启动补拉接线:projects 就绪后对所有已展开未拉取的可见组补一脚(与 toggleProject 同一动作)
{
  assert.match(src, /启动补拉/, 't1: 启动补拉 effect 存在(注释锚)');
  assert.match(src, /if \(!projects\.length\) return;\s*\n\s*const st = useStore\.getState\(\);\s*\n\s*const curHidden = st\.hiddenProjects \?\? hiddenRef\.current;\s*\n\s*const toFetch = new Set\(\[\s*\n\s*\.\.\.watcherRefreshTargets\(st\.expandedProjects, curHidden\)/, 't1: 遍历 expandedProjects 经 watcherRefreshTargets(与 watcher 同口径跳过 hidden)');
  assert.match(src, /if \(!st\.sessionsByProject\[h\]\) st\.fetchSessionsForPanel\(h\);\s*\n\s*}\s*\n\s*}, \[projects\]\)/, 't1: 幂等补拉且 deps=[projects]');
  // 与 toggleProject 同动作对照。r29 起 toggleProject 是【展开即 stale 刷新】
  // (不再只未缓存才拉 —— 打包版无 watcher,缓存可能是新会话诞生前的旧列表,
  // 见 check-r29-newsession-list.mjs);本钉相应更新为新口径。
  assert.match(src, /if \(!isOpen\) st\.fetchSessionsForPanel\(hash\);/, 't1: toggleProject 展开即拉(r29 stale 刷新闻径)');
  assert.doesNotMatch(src, /if \(!isOpen && !st\.sessionsByProject\[hash\]\) st\.fetchSessionsForPanel\(hash\);/, 't1: 旧「未缓存才拉」门控已被 r29 取代');
}

// t2 isSelected 恒真加固:先判 sessionId 非空再比对(封死 undefined===undefined 路径)
// r388 起会话行统一经 FocusedSessionItem 自订阅聚焦会话 id（原四处 isSelected 表达式收拢为这一处选择器）；
// 非空守卫等价保留在 selector 内：mineSid 来自 session?.sessionId || null，为空直接 false。
{
  const m = src.match(/const mineSid = session\?\.sessionId \|\| null;\s*\n\s*\/\/[^\n]*\n\s*const isSelected = useStore\(\(s\) => \{\s*\n\s*if \(!mineSid\) return false;\s*\n\s*return \(\(s\.paneSessions\?\.\[s\.activeTabIndex \|\| 0\]\?\.sessionId\) \|\| null\) === mineSid;\s*\n\s*\}\);/);
  assert.ok(m, 't2: FocusedSessionItem 自订阅选中选择器带非空守卫(mineSid 为空返回 false)');
  assert.doesNotMatch(src, /isSelected=\{focusSession\?\.sessionId/, 't2: 裸等式清零');
  assert.doesNotMatch(src, /isSelected=\{!!session\.sessionId && focusSession/, 't2: 内联四处旧写法已收拢(FocusedSessionItem 统一自订阅)');
}

console.log('check-r27-sidebar-boot: all passed');
