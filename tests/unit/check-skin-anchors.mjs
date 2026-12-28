#!/usr/bin/env node
// 单测:r11-③ 稳定锚点层 —— skinAnchors.js 清单与源码 data-cgui 挂点双向闭合快照。
// 变异哨兵(实际验证过红):删任一挂点(如 send-btn)→ t2 红。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { globSync } from 'glob';
import { SKIN_ANCHORS, SKIN_ANCHOR_IDS } from '../../client/src/utils/skinAnchors.js';

const root = fileURLToPath(new URL('../..', import.meta.url));

// t1 清单形态:≥40、唯一、命名规范、都有说明
{
  // r13-①:drill-back 随钻入两页退役删除(skinAnchors.js 备案注释),40→39。
  assert.ok(SKIN_ANCHOR_IDS.length >= 39, `t1: 首批 ≥39(实际 ${SKIN_ANCHOR_IDS.length})`);
  assert.ok(!SKIN_ANCHOR_IDS.includes('drill-back'), 't1: drill-back 已按备案退役');
  // r174:r151w 把跨会话三种行统一成一个折叠行,挂点 peer-message → xs-notice(skinAnchors.js 备案注释)。
  assert.ok(!SKIN_ANCHOR_IDS.includes('peer-message'), 't1: peer-message 已按备案退役(并入 xs-notice)');
  assert.ok(!SKIN_ANCHOR_IDS.includes('session-active-dot'), 't1: session-active-dot 已按 r325 备案退役');
  assert.ok(SKIN_ANCHOR_IDS.includes('xs-notice'), 't1: xs-notice(跨会话消息折叠行)在清单内');
  assert.ok(SKIN_ANCHOR_IDS.includes('sidebar-header'), 't1: sidebar-header(左栏通顶 44px 顶区)在清单内');
  assert.ok(SKIN_ANCHOR_IDS.includes('sidebar-new-chat'), 't1: sidebar-new-chat(通栏/收起态新建对话按钮)在清单内');
  assert.equal(new Set(SKIN_ANCHOR_IDS).size, SKIN_ANCHOR_IDS.length, 't1: id 唯一');
  for (const a of SKIN_ANCHORS) {
    assert.match(a.id, /^[a-z][a-z0-9-]*$/, `t1: id 命名规范 ${a.id}`);
    assert.ok(a.desc && typeof a.desc === 'string', `t1: ${a.id} 有说明(供生成器/文档)`);
  }
}

// t2 双向闭合:清单内全部有挂点;源码 data-cgui 字面量不越清单
{
  let all = '';
  for (const f of globSync('client/src/**/*.jsx', { cwd: root })) {
    all += readFileSync(`${root}/${f}`, 'utf8');
  }
  // r275: settings-btn 与其余锚点全部使用静态 data-cgui="…" 字面量，全量双向闭合
  const missing = SKIN_ANCHOR_IDS.filter((id) => !all.includes(`data-cgui="${id}"`));
  assert.deepEqual(missing, [], `t2: 清单内锚点全部已挂,缺: ${missing.join(',')}`);
  // 源码中的 data-cgui="…" 字面量(排除 data-cgui-theme/data-cgui-skin 等其它属性)
  const used = [...all.matchAll(/data-cgui="([a-z0-9-]+)"/g)].map((m) => m[1]);
  const outside = [...new Set(used)].filter((id) => !SKIN_ANCHOR_IDS.includes(id));
  assert.deepEqual(outside, [], `t2: 挂点不越清单(新增锚点必须先进 skinAnchors.js),越界: ${outside.join(',')}`);
  // r275 版式 C: settings-btn 与 panel-dock 在左栏展开态与收起态均静态挂载（双态恒可见）
  const sidebarPanelsSrc = readFileSync(`${root}/client/src/components/SidebarQuickPanels.jsx`, 'utf8');
  assert.ok((sidebarPanelsSrc.match(/data-cgui="settings-btn"/g) || []).length >= 2, 't2: settings-btn 在展开态底栏与 44px 收起轨均静态挂载');
  assert.ok((sidebarPanelsSrc.match(/data-cgui="panel-dock"/g) || []).length >= 2, 't2: panel-dock 在展开态快捷面板与 44px 收起轨均静态挂载');
  for (const key of ['send-btn', 'stop-btn', 'composer', 'sidebar', 'session-row', 'project-row', 'topbar', 'badge-context', 'home', 'settings-btn', 'panel-dock']) {
    assert.ok(used.includes(key), `t2: 核心锚点 ${key} 已挂(哨兵锚)`);
  }
}

console.log('check-skin-anchors: all passed');
