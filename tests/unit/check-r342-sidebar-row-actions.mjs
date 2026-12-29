#!/usr/bin/env node
// r342-sidebar-row-actions 白盒单元测试：
//   1. sessionDots.js 手标未读 / 当前选中态保护 / 切走保留并释保护 / 切回自动清除 /
//      主动标记已读 / 新一轮运行清除 / forget 清除 / projectHash 联动 / 边界幂等性
//   2. Icon.jsx ArchiveBoxDown 细线梯形盒带向下箭头图标封装与 Archive 导出零破坏
//   3. SessionItem & UnifiedSidebar 源码接线守卫（5 项菜单 / 桌面零重复 / 稳定回调）
// Run: node tests/unit/check-r342-sidebar-row-actions.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCompletionTracker, resolveSessionDot } from '../../client/src/utils/sessionDots.js';

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const read = (p) => readFileSync(join(ROOT, p), 'utf8');

let pass = 0;
const fails = [];
const check = (name, fn) => {
  try {
    fn();
    pass += 1;
    console.log(`  ok  ${name}`);
  } catch (e) {
    fails.push(`${name}: ${e.message}`);
    console.log(`  FAIL ${name}\n       ${e.message}`);
  }
};

// ── 1. 未选中会话手标未读 & 未读列表联动 ─────────────────────────────────
check('T1 未选中会话手标未读：加入 unread、记录 projectHash、立即通知订阅者并可被筛选读取', () => {
  let changes = 0;
  const t = createCompletionTracker(() => { changes += 1; });

  t.markManualUnread('sess-a', 'proj-1', { isSelected: false });
  assert.equal(t.has('sess-a'), true);
  assert.equal(t.getProjectHash('sess-a'), 'proj-1');
  assert.deepEqual(t.getUnreadSessionEntries(), [{ sessionId: 'sess-a', projectHash: 'proj-1' }]);
  assert.equal(changes, 1);
  assert.equal(resolveSessionDot({ waiting: false, running: false, completedUnread: t.has('sess-a') }), 'done');

  // 重复手标幂等不触发多余通知
  t.markManualUnread('sess-a', 'proj-1', { isSelected: false });
  assert.equal(changes, 1);

  // 未选中观测保持 unread
  t.observe('sess-a', false, false);
  assert.equal(t.has('sess-a'), true);

  // 选中后立即自动清除
  t.observe('sess-a', false, true);
  assert.equal(t.has('sess-a'), false);
  assert.equal(changes, 2);
});

// ── 2. 当前已选中会话手标未读：持续选中保护、切走保留、切回自动清除 ────────
check('T2 已选中会话手标未读：同帧/持续选中不清除，切走释保护但留点，再切回自动清除', () => {
  let changes = 0;
  const t = createCompletionTracker(() => { changes += 1; });

  // 初始已选中且空闲
  t.observe('sess-sel', false, true, 'proj-1');
  assert.equal(t.has('sess-sel'), false);

  // 对当前已选中会话手标未读
  t.markManualUnread('sess-sel', 'proj-1', { isSelected: true });
  assert.equal(t.has('sess-sel'), true);
  assert.equal(changes, 1);

  // 同帧及后续多次 observe(id, false, true) 不得清除
  t.observe('sess-sel', false, true);
  t.observe('sess-sel', false, true);
  assert.equal(t.has('sess-sel'), true, '持续选中期间不得被 observe 误清');
  assert.equal(changes, 1);

  // 切走至其他会话（isSelected=false）：释放保护但保留 unread
  t.observe('sess-sel', false, false);
  assert.equal(t.has('sess-sel'), true, '切走后未读圆点须保留');
  assert.equal(changes, 1);

  // 再次切回该会话（isSelected=true 且无保护）：自动清除 unread
  t.observe('sess-sel', false, true);
  assert.equal(t.has('sess-sel'), false, '再次切回须自动清除未读圆点');
  assert.equal(changes, 2);
});

// ── 3. 主动标记已读（markRead）清除 unread 与选中保护 ─────────────────────
check('T3 主动 markRead 立即清除未读及选中保护，再次未选中/选中不残留', () => {
  let changes = 0;
  const t = createCompletionTracker(() => { changes += 1; });

  t.markManualUnread('sess-r', 'proj-2', { isSelected: true });
  assert.equal(t.has('sess-r'), true);
  assert.equal(changes, 1);

  t.markRead('sess-r');
  assert.equal(t.has('sess-r'), false);
  assert.equal(changes, 2);

  // 幂等二次 markRead 不重复通知
  t.markRead('sess-r');
  assert.equal(changes, 2);

  // 选中保护已清理：后续先自动完成再选中应立即清除，不会残留旧保护
  t.observe('sess-r', true, false);
  t.observe('sess-r', false, false);
  assert.equal(t.has('sess-r'), true);
  t.observe('sess-r', false, true);
  assert.equal(t.has('sess-r'), false);
});

// ── 4. 新一轮运行（running=true）立即清除 unread 与选中保护 ───────────────
check('T4 会话开始新一轮运行时立即清除手标未读与选中保护', () => {
  let changes = 0;
  const t = createCompletionTracker(() => { changes += 1; });

  t.markManualUnread('sess-run', 'proj-1', { isSelected: true });
  assert.equal(t.has('sess-run'), true);
  assert.equal(changes, 1);

  // 当前选中态下开始运行 -> 立即清除 unread 与保护
  t.observe('sess-run', true, true);
  assert.equal(t.has('sess-run'), false);
  assert.equal(changes, 2);

  // 运行结束仍选中 -> 不置位
  t.observe('sess-run', false, true);
  assert.equal(t.has('sess-run'), false);
});

// ── 5. forget 移除会话时同步清除 unread、保护与 projectHash ───────────────
check('T5 forget 移除会话同时清理 unread、选中保护、projectHash 与边界空 ID 防御', () => {
  let changes = 0;
  const t = createCompletionTracker(() => { changes += 1; });

  t.markManualUnread('sess-del', 'proj-9', { isSelected: true });
  assert.equal(t.has('sess-del'), true);
  assert.equal(t.getProjectHash('sess-del'), 'proj-9');
  assert.equal(changes, 1);

  t.forget('sess-del');
  assert.equal(t.has('sess-del'), false);
  assert.equal(t.getProjectHash('sess-del'), null);
  assert.equal(t._size(), 0);
  assert.equal(changes, 2);

  // 删除后再出现同名会话时不得继承残留的选中保护
  t.markCompletedUnread('sess-del', 'proj-9');
  assert.equal(t.has('sess-del'), true);
  t.observe('sess-del', false, true);
  assert.equal(t.has('sess-del'), false);

  // 空 sessionId 安全忽略
  const before = changes;
  t.markManualUnread('', 'proj-1', { isSelected: true });
  t.markManualUnread(null, 'proj-1', { isSelected: false });
  t.markRead('');
  t.markRead(undefined);
  assert.equal(changes, before);
});

// ── 6. 运行中会话拒绝手动标记未读 ─────────────────────────────────────────
check('T6 运行中会话拒绝 markManualUnread（不写入 unread 且不触发通知）', () => {
  let changes = 0;
  const t = createCompletionTracker(() => { changes += 1; });

  t.observe('sess-busy', true, false, 'proj-1');
  t.markManualUnread('sess-busy', 'proj-1', { isSelected: false });
  assert.equal(t.has('sess-busy'), false, '未选中但运行中的会话拒绝手标未读');
  assert.equal(changes, 0);

  t.observe('sess-busy-sel', true, true, 'proj-1');
  t.markManualUnread('sess-busy-sel', 'proj-1', { isSelected: true });
  assert.equal(t.has('sess-busy-sel'), false, '已选中且运行中的会话拒绝手标未读');
  assert.equal(changes, 0);

  // 运行结束后（未选中）正常自动边沿标未读，后续可正常手标/已读
  t.observe('sess-busy', false, false);
  assert.equal(t.has('sess-busy'), true);
  t.markRead('sess-busy');
  assert.equal(t.has('sess-busy'), false);
  t.markManualUnread('sess-busy', 'proj-1', { isSelected: false });
  assert.equal(t.has('sess-busy'), true);
});

// ── 7. 脱离列表项挂载生命周期：syncFocusedSession 切走释放保护、切回清未读 ──
check('T7 无 observe 挂载调用下，经 syncFocusedSession 切走再切回自动清除手标未读', () => {
  let changes = 0;
  const t = createCompletionTracker(() => { changes += 1; });

  // 初始聚焦 sess-a，并对其手标未读（随后假设侧栏折叠/卸载，不再有任何 observe 调用）
  t.syncFocusedSession('sess-a');
  t.markManualUnread('sess-a', 'proj-1', { isSelected: true });
  assert.equal(t.has('sess-a'), true);
  assert.equal(changes, 1);

  // 同聚焦重复同步不误清
  t.syncFocusedSession('sess-a');
  assert.equal(t.has('sess-a'), true);
  assert.equal(changes, 1);

  // 全局焦点切离到 sess-b：释放 sess-a 的选中保护但保留 unread
  t.syncFocusedSession('sess-b');
  assert.equal(t.has('sess-a'), true, '切离后未读状态保留');
  assert.equal(changes, 1);

  // 再次切回 sess-a（仍无任何 observe 调用）：自动清除 unread 并通知订阅者
  t.syncFocusedSession('sess-a');
  assert.equal(t.has('sess-a'), false, '切回后须自动清除未读');
  assert.equal(changes, 2);

  // 切到空焦点(null)同样释放选中保护，再切回清未读
  t.markManualUnread('sess-a', 'proj-1', { isSelected: true });
  assert.equal(t.has('sess-a'), true);
  t.syncFocusedSession(null);
  assert.equal(t.has('sess-a'), true);
  t.syncFocusedSession('sess-a');
  assert.equal(t.has('sess-a'), false);

  // forget 同步清理 lastFocusedSessionId 与保护
  t.markManualUnread('sess-c', 'proj-2', { isSelected: true });
  t.forget('sess-c');
  assert.equal(t.has('sess-c'), false);
});

// ── 8. 图标、菜单与分屏稳定回调源码守卫 ───────────────────────────────────
check('T8 Icon.jsx 导出 ArchiveBoxDown（共享 archive 语义）、SessionItem 5 项菜单零重复、UnifiedSidebar 稳定绑定', () => {
  const iconSrc = read('client/src/components/Icon.jsx');
  assert.match(iconSrc, /export const Archive = wrap\("archive", L_Archive\);/, '保留既有 Archive 导出');
  assert.match(iconSrc, /export const ArchiveBoxDown = wrap\("archive", L_ArchiveBoxDown\);/, '经 wrap("archive", ...) 导出 ArchiveBoxDown 支持皮肤替换');
  assert.match(iconSrc, /data-icon="archive-box-down"/, '图标根节点带 data-icon="archive-box-down"');

  const appSrc = read('client/src/App.jsx');
  const start = appSrc.indexOf('function SessionItem({');
  const end = appSrc.indexOf('export const FORK_RUNNING_CONFIRM');
  assert.ok(start > 0 && end > start);
  const item = appSrc.slice(start, end);
  assert.match(item, /<ArchiveBoxDown size=\{13\} \/>/, '行末快捷归档使用 ArchiveBoxDown');
  assert.match(item, /aria-label=\{isArchived \? '取消归档' : '归档对话'\}/, '快捷归档 aria-label 为归档对话');
  assert.match(item, /act: 'unread'[\s\S]*?disabled: isDraft \|\| \(running && !isUnread\)/, '菜单包含标记未读/已读且运行中禁用标未读');
  assert.match(item, /act: 'split'[\s\S]*?vis: 'hidden md:flex'/, '分屏打开仅桌面端可见');
  assert.match(item, /act: 'archive'[\s\S]*?vis: 'flex md:hidden'/, '桌面端三点菜单隐藏归档项');
  assert.match(item, /data-testid="session-actions-delete"[\s\S]*?flex md:hidden/, '桌面端三点菜单隐藏删除项');
  assert.match(item, /type="button"\s+role="menuitem"/, '三点菜单按钮带 type="button"');
  assert.match(appSrc, /completionTracker\.syncFocusedSession\(focusedSessionId\)/, '根组件常驻同步 focusedSessionId');

  const sbSrc = read('client/src/components/UnifiedSidebar.jsx');
  assert.match(sbSrc, /const handleToggleUnread = \(session\) =>/, 'UnifiedSidebar 定义 handleToggleUnread');
  assert.match(sbSrc, /if \(st\.runningSessionIds\?\.has\(sid\)\) return;/, 'handleToggleUnread 实时校验运行态防误标');
  assert.match(sbSrc, /const handleOpenSplit = \(session, project\) =>/, 'UnifiedSidebar 定义 handleOpenSplit');
  assert.match(sbSrc, /if \(fullSess\.projectHash\)\s*\{\s*st\.fetchMessages/, 'handleOpenSplit 对 projectHash 判空');
  assert.match(sbSrc, /cgui:exit-panel-expand/, 'handleOpenSplit 退出面板展开遮挡');
  assert.match(sbSrc, /onToggleUnread:\s*\(sess\) => cbRef\.current\.handleToggleUnread\(sess\)/, 'bindRow 稳定绑定 onToggleUnread');
  assert.match(sbSrc, /onOpenSplit:\s*\(sess\) => cbRef\.current\.handleOpenSplit\(sess, projRef\.current\.get\(hash\)\)/, 'bindRow 稳定绑定 onOpenSplit');
});

console.log(`\ncheck-r342-sidebar-row-actions: ${pass} passed, ${fails.length} failed`);
if (fails.length) process.exit(1);
