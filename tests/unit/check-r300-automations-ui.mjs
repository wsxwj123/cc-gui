#!/usr/bin/env node
// r300-automations PKG-6 前端白盒单测：
// 覆盖 15 面板顺序与快捷键 1..9/0 不错位、automationStore 精简 WS 合并/重连收敛/桌面通知 <=120 字、
// badgeCount 99+ 格式化与 SidebarQuickPanels 真实渲染、AutomationsPanel 全部必需 data-testid、
// 零 emoji 与表单校验 / bypassPermissions 二次确认契约。
// node tests/unit/check-r300-automations-ui.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import {
  BUILTIN_BROWSER_UI_ENABLED,
  PANEL_MAP_ORDER,
  TOOL_PANEL_IDS,
  DEFAULT_PINNED_PANELS,
  MAX_PINNED_PANELS,
  PANEL_META,
  formatPanelShortcut,
  isProjectScopedPanel,
  canExpandPanelToMain,
} from '../../client/src/utils/layoutBudget.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLIENT_DIR = join(ROOT, 'client');
const requireCjs = createRequire(import.meta.url);

// 最小浏览器全局替身（仅用于 esbuild 打包后在 Node 跑真实 store 与 SSR 渲染测试）
{
  const mem = new Map();
  const storage = {
    get length() { return mem.size; },
    key: (i) => [...mem.keys()][i] ?? null,
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { mem.set(k, String(v)); },
    removeItem: (k) => { mem.delete(k); },
    clear: () => mem.clear(),
  };
  const noop = () => {};
  globalThis.window = globalThis;
  Object.assign(globalThis, {
    localStorage: storage,
    sessionStorage: storage,
    addEventListener: noop,
    removeEventListener: noop,
    dispatchEvent: () => true,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    location: { href: 'http://127.0.0.1:6999/', origin: 'http://127.0.0.1:6999', protocol: 'http:', host: '127.0.0.1:6999', hostname: '127.0.0.1', port: '6999', pathname: '/' },
    document: {
      hidden: false,
      visibilityState: 'visible',
      hasFocus: () => true,
      addEventListener: noop,
      removeEventListener: noop,
      querySelector: () => null,
      querySelectorAll: () => [],
    },
  });
  try {
    Object.defineProperty(globalThis, 'navigator', {
      value: { userAgent: 'node', platform: 'MacIntel', language: 'zh-CN' },
      configurable: true,
    });
  } catch {
    // 忽略只读 navigator
  }
}

let pass = 0;
let fail = 0;
async function check(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    fail += 1;
    console.error(`  ✗ ${name}\n    ${err?.stack || err?.message || err}`);
  }
}

async function loadFrontendBundle() {
  let esbuild;
  try {
    esbuild = requireCjs(join(CLIENT_DIR, 'node_modules/esbuild'));
    requireCjs(join(CLIENT_DIR, 'node_modules/react-dom/server'));
  } catch {
    return null;
  }
  const work = mkdtempSync(join(tmpdir(), 'cgui-r300-ui-'));
  const entry = join(work, 'entry.jsx');
  const src = (p) => JSON.stringify(join(CLIENT_DIR, 'src', p));
  writeFileSync(entry, [
    "import React from 'react';",
    "import { renderToStaticMarkup } from 'react-dom/server';",
    `export * as automationStore from ${src('stores/automationStore.js')};`,
    `export * as sessionStore from ${src('stores/sessionStore.js')};`,
    `export * as desktopNotify from ${src('utils/desktopNotify.js')};`,
    `export * as quickPanels from ${src('components/SidebarQuickPanels.jsx')};`,
    `export * as automationsPanel from ${src('components/AutomationsPanel.jsx')};`,
    `import { SidebarQuickPanelsExpanded, SidebarCollapsedTopbarControls } from ${src('components/SidebarQuickPanels.jsx')};`,
    `import { AutomationsPanel } from ${src('components/AutomationsPanel.jsx')};`,
    'export const renderExpandedQuickPanels = (props) => renderToStaticMarkup(React.createElement(SidebarQuickPanelsExpanded, props));',
    'export const renderCollapsedControls = (props) => renderToStaticMarkup(React.createElement(SidebarCollapsedTopbarControls, props));',
    'export const renderAutomationsPanel = (props) => renderToStaticMarkup(React.createElement(AutomationsPanel, props));',
  ].join('\n'));

  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    outfile: join(work, 'bundle.cjs'),
    jsx: 'automatic',
    nodePaths: [join(CLIENT_DIR, 'node_modules')],
    logLevel: 'silent',
    loader: { '.js': 'jsx', '.css': 'empty', '.svg': 'empty', '.png': 'empty' },
  });
  const mod = requireCjs(join(work, 'bundle.cjs'));
  return { ...mod, cleanup: () => rmSync(work, { recursive: true, force: true }) };
}

// 1. 面板顺序与 r352 12 项(3+9)分流：automations 属默认 3 项并在右侧并排画布打开
await check('1. 17 面板顺序：extensions → automations → artifacts → browser → settings，默认常驻含 automations 且属右侧画布', () => {
  assert.equal(PANEL_MAP_ORDER.length, 17);
  assert.equal(TOOL_PANEL_IDS.length, BUILTIN_BROWSER_UI_ENABLED ? 12 : 11);
  assert.equal(MAX_PINNED_PANELS, 12);
  assert.deepEqual(
    [...DEFAULT_PINNED_PANELS],
    BUILTIN_BROWSER_UI_ENABLED ? ['files', 'automations', 'browser'] : ['files', 'automations'],
  );

  const first9 = PANEL_MAP_ORDER.slice(0, 9);
  assert.deepEqual(first9, ['files', 'term', 'changes', 'monitor', 'agents', 'usage', 'processes', 'mcp', 'skills']);
  assert.equal(PANEL_MAP_ORDER[11], 'market');
  assert.equal(PANEL_MAP_ORDER[12], 'automations');
  assert.equal(PANEL_MAP_ORDER[13], 'artifacts');
  assert.equal(PANEL_MAP_ORDER[14], 'browser');
  assert.equal(PANEL_MAP_ORDER[15], 'extensions');
  assert.equal(PANEL_MAP_ORDER[16], 'settings');

  for (let i = 0; i < 9; i += 1) {
    assert.equal(formatPanelShortcut(first9[i], true), `⌘${i + 1}`);
    assert.equal(formatPanelShortcut(first9[i], false), `Ctrl+${i + 1}`);
  }
  assert.equal(formatPanelShortcut('settings', true), '⌘,');
  assert.equal(formatPanelShortcut('automations', true), '');
  assert.equal(isProjectScopedPanel('automations'), false);
  assert.equal(canExpandPanelToMain('automations'), false);
  assert.equal(PANEL_META.automations.shortLabel, '自动化');
  assert.equal(PANEL_META.automations.label, '定时自动化与收件箱');

  const appSrc = readFileSync(join(ROOT, 'client/src/App.jsx'), 'utf8');
  const m = appSrc.match(/const PANEL_MAP = \{([\s\S]*?)\n\};/);
  assert.ok(m, 'App.jsx 中必须存在 PANEL_MAP');
  const appKeys = [...m[1].matchAll(/^\s{2}([a-z]+):\s*\{/gm)].map((x) => x[1]);
  assert.deepEqual(appKeys, [...PANEL_MAP_ORDER], 'App.jsx PANEL_MAP 键序必须与 PANEL_MAP_ORDER 完全一致');
  assert.ok(!/SETTINGS_CENTER_PANEL_ROUTES\s*=\s*Object\.freeze\(\{[\s\S]*?\bautomations\s*:/.test(appSrc),
    'r352 M4: automations 已解除进设置中心拦截，必须在右侧并排画布打开');
});

// 2. 零 emoji、零原生弹窗与关键源码契约
await check('2. 前端新增/改动源码零 emoji 图标、零原生 confirm/alert/prompt，且完整包含 INTERFACE §6.2 全部必需 data-testid', () => {
  const panelSrc = readFileSync(join(ROOT, 'client/src/components/AutomationsPanel.jsx'), 'utf8');
  const quickSrc = readFileSync(join(ROOT, 'client/src/components/SidebarQuickPanels.jsx'), 'utf8');
  const scopeSrc = readFileSync(join(ROOT, 'client/src/components/PanelScopeContext.jsx'), 'utf8');
  const storeSrc = readFileSync(join(ROOT, 'client/src/stores/automationStore.js'), 'utf8');
  const wsSrc = readFileSync(join(ROOT, 'client/src/hooks/useWebSocket.js'), 'utf8');
  const appSrc = readFileSync(join(ROOT, 'client/src/App.jsx'), 'utf8');

  const emojiRe = /\p{Extended_Pictographic}/u;
  assert.equal(emojiRe.test(panelSrc), false, 'AutomationsPanel.jsx 不得包含任何 emoji 字符');
  assert.equal(emojiRe.test(quickSrc), false, 'SidebarQuickPanels.jsx 不得包含任何 emoji 字符');
  assert.equal(emojiRe.test(scopeSrc), false, 'PanelScopeContext.jsx 不得包含任何 emoji 字符');
  assert.equal(emojiRe.test(storeSrc), false, 'automationStore.js 不得包含任何 emoji 字符');

  const nativeDialogRe = /\b(?:window\.|globalThis\.|self\.)?(?:confirm|alert|prompt)\s*\(/;
  assert.equal(nativeDialogRe.test(panelSrc), false, 'AutomationsPanel.jsx 不得调用原生 confirm/alert/prompt');
  assert.equal(nativeDialogRe.test(storeSrc), false, 'automationStore.js 不得调用原生 confirm/alert/prompt');

  const requiredPanelTestIds = [
    'automations-panel',
    'automations-tab-inbox',
    'automations-tab-tasks',
    'automations-new-btn',
    'automations-concurrency-select',
    'inbox-filter-unread',
    'inbox-filter-all',
    'inbox-filter-archived',
    'inbox-mark-all-read',
    'automation-run-item-',
    'run-open-session-',
    'run-toggle-read-',
    'run-archive-',
    'run-cancel-',
    'run-retry-',
    'run-clean-worktree-',
    'automation-task-item-',
    'task-toggle-',
    'task-run-now-',
    'task-edit-',
    'task-delete-',
    'automation-form',
    'automation-input-name',
    'automation-select-cwd',
    'automation-input-prompt',
    'automation-schedule-preset',
    'automation-select-tz',
    'automation-schedule-preview',
    'automation-select-perm',
    'automation-select-session-mode',
    'automation-select-env',
    'automation-select-missed-policy',
    'automation-input-timeout',
    'automation-bypass-confirm',
    'automation-save-paused',
    'automation-save-enable',
  ];
  for (const tid of requiredPanelTestIds) {
    assert.ok(panelSrc.includes(tid), `AutomationsPanel.jsx 缺少必需 data-testid: ${tid}`);
  }

  for (const wsType of ['automation:task-changed', 'automation:run-updated', 'automation:summary']) {
    assert.ok(wsSrc.includes(wsType), `useWebSocket.js 必须订阅 ${wsType}`);
  }
  assert.ok(panelSrc.includes('createPortal('), 'AutomationsPanel.jsx 须通过 createPortal 将 bypassModal 挂载到 document.body');
  assert.ok(panelSrc.includes('document.body'), 'AutomationsPanel.jsx bypassModal Portal 目标应为 document.body');
  assert.ok(quickSrc.includes('panel-badge-'), 'SidebarQuickPanels.jsx 必须支持 panel-badge-<id>');
  assert.ok(/market:\s*Package,\s*\n\s*automations:\s*Clock,\s*\n\s*artifacts:\s*Layers,\s*\n\s*browser:\s*Globe,\s*\n\s*settings:\s*Settings,/.test(scopeSrc),
    'PanelScopeContext.jsx PANEL_ICONS 须按 market → automations → artifacts → browser → settings 顺序注册');
  assert.ok(appSrc.includes('openAutomationSession'), 'App.jsx 必须实现跨工作区/隐藏 Worktree 跳转函数');
});

const bundle = await loadFrontendBundle();
if (!bundle) {
  console.log('! 跳过运行时 bundle 测试：未找到 client/node_modules/esbuild 或 react-dom');
} else {
  try {
    const {
      automationStore,
      sessionStore,
      desktopNotify,
      quickPanels,
      automationsPanel,
      renderExpandedQuickPanels,
      renderCollapsedControls,
      renderAutomationsPanel,
    } = bundle;

    // 3. automationStore 精简 WS 合并、重连收敛与桌面通知 <=120 字
    await check('3. automationStore：WS 精简事件合并保留本地 prompt、scheduled 局部 patch 与三筛选收敛', () => {
      const { useAutomationStore } = automationStore;
      useAutomationStore.getState().reset();

      // 初始全量 task 带完整 prompt
      useAutomationStore.setState({
        tasks: [{
          id: 't1',
          name: '巡检任务',
          prompt: 'FULL_SECRET_PROMPT_64KB',
          promptPreview: 'FULL_SECRET_PROMPT',
          scheduleText: '工作日 09:00',
          enabled: true,
          nextRunAt: '2026-12-24T01:00:00.000Z',
          updatedAt: '2026-12-23T01:00:00.000Z',
        }],
      });

      // WS updated 精简广播不含 prompt → 须保留既有 prompt
      useAutomationStore.getState().handleWsEvent({
        type: 'automation:task-changed',
        action: 'updated',
        taskId: 't1',
        task: {
          id: 't1',
          name: '巡检任务（改名）',
          promptPreview: 'FULL_SECRET_PROMPT',
          scheduleText: '每天 09:00',
          enabled: true,
          updatedAt: '2026-12-23T02:00:00.000Z',
        },
        summary: { unreadCount: 0, runningCount: 0, enabledCount: 1, totalTasks: 1, maxConcurrentRuns: 3, retainedWorktreeCount: 0 },
      });
      const afterUpdate = useAutomationStore.getState();
      assert.equal(afterUpdate.tasks[0].name, '巡检任务（改名）');
      assert.equal(afterUpdate.tasks[0].prompt, 'FULL_SECRET_PROMPT_64KB', 'WS 精简更新不得抹除本地完整 prompt');
      assert.equal(afterUpdate.settings.maxConcurrentRuns, 3);

      // WS scheduled 仅传精简 patch → 不丢 name/scheduleText/prompt
      useAutomationStore.getState().handleWsEvent({
        type: 'automation:task-changed',
        action: 'scheduled',
        taskId: 't1',
        patch: {
          id: 't1',
          enabled: true,
          nextRunAt: '2026-12-25T01:00:00.000Z',
          lastRunAt: '2026-12-24T01:00:00.000Z',
          lastRunId: 'r1',
          lastRunStatus: 'running',
          updatedAt: '2026-12-24T01:00:00.000Z',
        },
        summary: { unreadCount: 0, runningCount: 1, enabledCount: 1, totalTasks: 1, maxConcurrentRuns: 3, retainedWorktreeCount: 0 },
      });
      assert.equal(useAutomationStore.getState().tasks[0].name, '巡检任务（改名）');
      assert.equal(useAutomationStore.getState().tasks[0].nextRunAt, '2026-12-25T01:00:00.000Z');
      assert.equal(useAutomationStore.getState().summary.runningCount, 1);

      // WS deleted 移除任务
      useAutomationStore.getState().handleWsEvent({
        type: 'automation:task-changed',
        action: 'deleted',
        taskId: 't1',
        summary: { unreadCount: 0, runningCount: 0, enabledCount: 0, totalTasks: 0, maxConcurrentRuns: 3, retainedWorktreeCount: 0 },
      });
      assert.equal(useAutomationStore.getState().tasks.length, 0);

      // WS run-updated 在 unread 筛选下：running 不入 unread，落终态未读立即入列，标已读后移出
      useAutomationStore.getState().setRunsFilter('unread');
      useAutomationStore.getState().handleWsEvent({
        type: 'automation:run-updated',
        run: { id: 'r1', taskId: 't1', taskName: '巡检', status: 'running', phase: 'executing', read: true, archived: false, startedAt: '2026-12-23T03:00:00.000Z' },
        summary: { unreadCount: 0, runningCount: 1, enabledCount: 0, totalTasks: 0, maxConcurrentRuns: 2, retainedWorktreeCount: 0 },
      });
      assert.equal(useAutomationStore.getState().runs.length, 0, 'running 记录不得进入 unread 筛选');

      useAutomationStore.getState().handleWsEvent({
        type: 'automation:run-updated',
        run: { id: 'r1', taskId: 't1', taskName: '巡检', status: 'succeeded', phase: 'done', read: false, archived: false, summary: '完成', startedAt: '2026-12-23T03:00:00.000Z' },
        summary: { unreadCount: 1, runningCount: 0, enabledCount: 0, totalTasks: 0, maxConcurrentRuns: 2, retainedWorktreeCount: 0 },
      });
      assert.equal(useAutomationStore.getState().runs.length, 1);

      // automation:summary unreadCount=0 同步清空 unread 列表
      useAutomationStore.getState().handleWsEvent({
        type: 'automation:summary',
        summary: { unreadCount: 0, runningCount: 0, enabledCount: 0, totalTasks: 0, maxConcurrentRuns: 2, retainedWorktreeCount: 0 },
      });
      assert.equal(useAutomationStore.getState().runs.length, 0);
    });

    await check('4. automationStore：桌面通知截断 <=120 字、同 Run 不重复推送、后台 hidden/失焦门控与重连收敛', async () => {
      const { useAutomationStore, setAutomationStoreAdapters, truncateNotifyBody } = automationStore;
      useAutomationStore.getState().reset();
      desktopNotify.resetNotifyState();

      const sent = [];
      let hiddenFlag = true;
      let focusedFlag = true; // 模拟页面 hidden=true 但 hasFocus 仍为 true 的场景
      const fetchedUrls = [];

      setAutomationStoreAdapters({
        isDocumentHidden: () => hiddenFlag,
        isDocumentFocused: () => focusedFlag,
        desktopNotifyEnabled: () => true,
        sendNotification: (plan) => sent.push(plan),
        maybeNotify: (notice) => {
          const plan = desktopNotify.planNotification({
            key: notice.key,
            title: notice.title,
            body: notice.body,
            now: Date.now(),
            enabled: true,
            focused: focusedFlag,
          });
          if (plan) sent.push(plan);
          return plan;
        },
        fetch: async (url) => {
          fetchedUrls.push(String(url));
          if (String(url).startsWith('/api/automations/runs')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                ok: true,
                runs: [{ id: 'r-hist', taskId: 't1', status: 'succeeded', phase: 'done', read: false, archived: false, startedAt: '2026-12-23T01:00:00.000Z' }],
                total: 1,
                summary: { unreadCount: 1, runningCount: 0, enabledCount: 1, totalTasks: 1, maxConcurrentRuns: 2, retainedWorktreeCount: 0 },
              }),
            };
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              tasks: [{ id: 't1', name: '重连任务', enabled: true, updatedAt: '2026-12-23T01:00:00.000Z' }],
              settings: { maxConcurrentRuns: 4 },
              summary: { unreadCount: 1, runningCount: 0, enabledCount: 1, totalTasks: 1, maxConcurrentRuns: 4, retainedWorktreeCount: 0 },
            }),
          };
        },
      });

      assert.equal(truncateNotifyBody('a'.repeat(300)).length, 120);
      assert.ok(truncateNotifyBody('a'.repeat(300)).endsWith('…'));

      // 1) 运行中 → 终态 succeeded 超长摘要 → 发 1 条通知且 body <= 120
      const longSummary = '长摘要内容'.repeat(60);
      useAutomationStore.getState().handleWsEvent({
        type: 'automation:run-updated',
        run: { id: 'r-notify-1', taskId: 't1', taskName: '长正文任务', status: 'running', phase: 'executing', read: true, archived: false, startedAt: '2026-12-23T04:00:00.000Z' },
        summary: { unreadCount: 0, runningCount: 1, enabledCount: 1, totalTasks: 1, maxConcurrentRuns: 2, retainedWorktreeCount: 0 },
      });
      assert.equal(sent.length, 0, 'running 状态不应发通知');

      useAutomationStore.getState().handleWsEvent({
        type: 'automation:run-updated',
        run: { id: 'r-notify-1', taskId: 't1', taskName: '长正文任务', status: 'succeeded', phase: 'done', read: false, archived: false, summary: longSummary, startedAt: '2026-12-23T04:00:00.000Z' },
        summary: { unreadCount: 1, runningCount: 0, enabledCount: 1, totalTasks: 1, maxConcurrentRuns: 2, retainedWorktreeCount: 0 },
      });
      assert.equal(sent.length, 1, '新落终态且后台不可见时应发 1 条桌面通知');
      assert.ok(sent[0].body.length > 0 && sent[0].body.length <= 120, `通知正文长度须在 1..120，实际 ${sent[0].body.length}`);

      // 2) 同一 run 后续状态更新（如标已读或清理 worktree）不得重复发通知
      useAutomationStore.getState().handleWsEvent({
        type: 'automation:run-updated',
        run: { id: 'r-notify-1', taskId: 't1', taskName: '长正文任务', status: 'succeeded', phase: 'done', read: false, archived: false, summary: longSummary, startedAt: '2026-12-23T04:00:00.000Z' },
        summary: { unreadCount: 1, runningCount: 0, enabledCount: 1, totalTasks: 1, maxConcurrentRuns: 2, retainedWorktreeCount: 0 },
      });
      assert.equal(sent.length, 1, '同一 Run 不得重复触发桌面通知');

      // 3) cancelled 终态不发桌面通知
      useAutomationStore.getState().handleWsEvent({
        type: 'automation:run-updated',
        run: { id: 'r-cancel-1', taskId: 't1', taskName: '中止任务', status: 'cancelled', phase: 'done', read: false, archived: false, startedAt: '2026-12-23T04:01:00.000Z' },
        summary: { unreadCount: 2, runningCount: 0, enabledCount: 1, totalTasks: 1, maxConcurrentRuns: 2, retainedWorktreeCount: 0 },
      });
      assert.equal(sent.length, 1, 'cancelled 不应发桌面通知');

      // 4) 前台可见且有焦点时不发通知
      hiddenFlag = false;
      focusedFlag = true;
      useAutomationStore.getState().handleWsEvent({
        type: 'automation:run-updated',
        run: { id: 'r-fg-1', taskId: 't1', taskName: '前台任务', status: 'failed', phase: 'done', read: false, archived: false, error: '错误', startedAt: '2026-12-23T04:02:00.000Z' },
        summary: { unreadCount: 3, runningCount: 0, enabledCount: 1, totalTasks: 1, maxConcurrentRuns: 2, retainedWorktreeCount: 0 },
      });
      assert.equal(sent.length, 1, '窗口在前台时不应发桌面通知');

      // 5) 重连全量收敛并发单飞
      useAutomationStore.getState().setRunsFilter('unread');
      await Promise.all([
        useAutomationStore.getState().reconcileOnReconnect(),
        useAutomationStore.getState().reconcileOnReconnect(),
      ]);
      assert.equal(fetchedUrls.filter((u) => u === '/api/automations').length, 1, '重连收敛应单飞去重');
      assert.equal(fetchedUrls.filter((u) => u.includes('/api/automations/runs?filter=unread')).length, 1);
      assert.equal(useAutomationStore.getState().settings.maxConcurrentRuns, 4);
      assert.equal(useAutomationStore.getState().tasks[0].name, '重连任务');

      setAutomationStoreAdapters(null);
    });

    // 5. badgeCount 99+ 格式化与 SidebarQuickPanels 真实渲染
    await check('5. SidebarQuickPanels：formatBadgeCount 99+ 格式化与展开区默认含 automations / 收起态顶栏菜单渲染', () => {
      const { formatBadgeCount } = quickPanels;
      assert.equal(formatBadgeCount(0), '');
      assert.equal(formatBadgeCount(-5), '');
      assert.equal(formatBadgeCount(null), '');
      assert.equal(formatBadgeCount(1), '1');
      assert.equal(formatBadgeCount(99), '99');
      assert.equal(formatBadgeCount(100), '99+');
      assert.equal(formatBadgeCount(105), '99+');

      const noop = () => {};
      // 手动取消固定 automations 时：常驻区无 quick-panel-automations，「更多」有红点
      const htmlUnpinned = renderExpandedQuickPanels({
        pinned: BUILTIN_BROWSER_UI_ENABLED ? ['files', 'browser'] : ['files'],
        onPin: noop,
        onUnpin: noop,
        rightPanel: null,
        onTogglePanel: noop,
        panelStatusMap: {
          automations: { kind: 'attention', badgeCount: 105, title: '105 条未读' },
        },
      });
      assert.ok(!htmlUnpinned.includes('quick-panel-automations'), '取消固定后常驻区不应包含 automations');
      assert.ok(!htmlUnpinned.includes('panel-badge-automations'), '未固定折叠态，「更多」按钮只显红点不放 panel-badge-automations');
      assert.ok(htmlUnpinned.includes('bg-red-500'), '未固定有未读时「更多」按钮应有红点');

      // 默认 3 项已包含 automations：直接呈现 quick-panel-automations 与 99+ 胶囊
      const htmlPinned = renderExpandedQuickPanels({
        pinned: [...DEFAULT_PINNED_PANELS],
        onPin: noop,
        onUnpin: noop,
        rightPanel: null,
        onTogglePanel: noop,
        panelStatusMap: {
          automations: { kind: 'attention', badgeCount: 105, title: '105 条未读' },
        },
      });
      assert.ok(htmlPinned.includes('data-testid="quick-panel-automations"'));
      assert.ok(htmlPinned.includes('data-testid="panel-badge-automations"'));
      assert.ok(htmlPinned.includes('>99+<'));

      // 收起态顶栏回退入口组包含 section-sidebar-collapsed 与展开画布入口按钮
      const htmlCollapsed = renderCollapsedControls({
        pinned: [...DEFAULT_PINNED_PANELS],
        rightPanel: null,
        onTogglePanel: noop,
        panelStatusMap: {
          automations: { kind: 'attention', badgeCount: 105, title: '105 条未读' },
        },
      });
      assert.ok(htmlCollapsed.includes('data-tour="section-sidebar-collapsed"'));
      assert.ok(htmlCollapsed.includes('data-testid="collapsed-tools-btn"'));

      // 未读清零、仅运行中时：无数字角标，切回绿点
      const htmlRunning = renderExpandedQuickPanels({
        pinned: [...DEFAULT_PINNED_PANELS],
        onPin: noop,
        onUnpin: noop,
        rightPanel: null,
        onTogglePanel: noop,
        panelStatusMap: {
          automations: { kind: 'running', title: '1 个运行中' },
        },
      });
      assert.ok(!htmlRunning.includes('panel-badge-automations'));
      assert.ok(htmlRunning.includes('bg-emerald-500'));
      assert.ok(htmlRunning.includes('data-status="running"'));
    });

    // 6. AutomationsPanel 表单校验、bypassPermissions 二次确认与真实组件渲染
    await check('6. AutomationsPanel：表单校验、bypassPermissions 全路径二次确认与收件箱真渲染契约', () => {
      const {
        needsBypassConfirmation,
        validateAutomationForm,
        formatPreviewTime,
        formatDurationMs,
      } = automationsPanel;

      // bypassPermissions 全路径二次确认
      assert.equal(needsBypassConfirmation({ permissionMode: 'default', isEdit: false }), false);
      assert.equal(needsBypassConfirmation({ permissionMode: 'bypassPermissions', isEdit: false }), true);
      assert.equal(needsBypassConfirmation({
        permissionMode: 'bypassPermissions',
        isEdit: true,
        initialTask: { permissionMode: 'default', cwd: '/a', prompt: 'p' },
        cwd: '/a',
        prompt: 'p',
      }), true, '从安全档切入 bypassPermissions 必须二次确认');
      assert.equal(needsBypassConfirmation({
        permissionMode: 'bypassPermissions',
        isEdit: true,
        initialTask: { permissionMode: 'bypassPermissions', cwd: '/a', prompt: 'p1' },
        cwd: '/a',
        prompt: 'p2',
      }), true, '已是 bypassPermissions 修改 prompt 必须二次确认');
      assert.equal(needsBypassConfirmation({
        permissionMode: 'bypassPermissions',
        isEdit: true,
        initialTask: { permissionMode: 'bypassPermissions', cwd: '/a', prompt: 'p1' },
        cwd: '/b',
        prompt: 'p1',
      }), true, '已是 bypassPermissions 修改 cwd 必须二次确认');
      assert.equal(needsBypassConfirmation({
        permissionMode: 'bypassPermissions',
        isEdit: true,
        initialTask: { permissionMode: 'bypassPermissions', cwd: '/a', prompt: 'p1' },
        cwd: '/a/',
        prompt: 'p1',
      }), false, '仅改名称/日程不改 cwd/prompt 无需重复弹窗');

      // 表单校验拦截非法输入、放行合法输入
      const baseValid = {
        name: '每日巡检',
        cwd: '/Users/demo/repo',
        prompt: '检查测试状态',
        scheduleType: 'cron',
        cronExpr: '0 9 * * 1-5',
        missedPolicy: 'catch_up_once',
        graceWindowMinutes: 1440,
        timeoutMinutes: 15,
        model: '',
        worktreeBaseRef: '',
      };
      assert.equal(validateAutomationForm(baseValid), null);
      assert.ok(validateAutomationForm({ ...baseValid, name: '   ' }));
      assert.ok(validateAutomationForm({ ...baseValid, name: 'a'.repeat(121) }));
      assert.ok(validateAutomationForm({ ...baseValid, cwd: '' }));
      assert.ok(validateAutomationForm({ ...baseValid, prompt: '' }));
      assert.ok(validateAutomationForm({ ...baseValid, timeoutMinutes: 0 }));
      assert.ok(validateAutomationForm({ ...baseValid, timeoutMinutes: 61 }));
      assert.ok(validateAutomationForm({ ...baseValid, model: '--inject' }));
      assert.ok(validateAutomationForm({ ...baseValid, worktreeBaseRef: '-bad-ref' }));
      assert.ok(validateAutomationForm({ ...baseValid, scheduleType: 'once', runAtLocal: '2020-01-01T00:00' }));

      // 时间与耗时格式化
      const previewStr = formatPreviewTime('2026-12-24T01:00:00.000Z', 'Asia/Shanghai');
      assert.match(previewStr, /\d{2}-\d{2}\s+\d{2}:\d{2}/, `预览时间应匹配 MM-DD HH:mm，实际: ${previewStr}`);
      assert.equal(formatDurationMs(65_000), '1m 5s');

      // 真渲染 AutomationsPanel（含运行中与终态保留 Worktree 两条记录）
      const seedPatch = {
        tasks: [],
        runs: [
          {
            id: 'run-live',
            taskId: 't1',
            taskName: '正在跑的任务',
            cwd: '/repo',
            effectiveCwd: '/repo',
            trigger: 'manual',
            status: 'running',
            phase: 'executing',
            sessionId: null,
            executionEnv: 'local',
            permissionMode: 'default',
            headlessDenyCount: 0,
            read: true,
            archived: false,
            startedAt: '2026-12-23T05:00:00.000Z',
          },
          {
            id: 'run-wt',
            taskId: 't2',
            taskName: '工作树任务',
            cwd: '/repo',
            effectiveCwd: '/repo-worktrees/auto-123456-abcdef',
            projectHash: '-repo-worktrees-auto-123456-abcdef',
            trigger: 'scheduled',
            status: 'failed',
            phase: 'done',
            sessionId: 'sess-wt-1',
            executionEnv: 'worktree',
            permissionMode: 'default',
            headlessDenyCount: 2,
            summary: '摘要测试文本',
            error: '受限操作已拒绝',
            errorCode: 'AUTO_TURN_FAILED',
            worktree: { path: '/repo-worktrees/auto-123456-abcdef', branch: 'gui/auto-123456-abcdef', status: 'retained', dirtyFileCount: 1, aheadCommitCount: 0 },
            read: false,
            archived: false,
            startedAt: '2026-12-23T04:00:00.000Z',
            durationMs: 12_000,
          },
        ],
        runsFilter: 'all',
        summary: { unreadCount: 1, runningCount: 1, enabledCount: 0, totalTasks: 0, maxConcurrentRuns: 2, retainedWorktreeCount: 1 },
        settings: { maxConcurrentRuns: 2 },
      };
      Object.assign(automationStore.useAutomationStore.getInitialState(), seedPatch);
      automationStore.useAutomationStore.setState(seedPatch);

      // r371: 注入已解析本机 remoteAuth 前置以渲染受 Fail-Closed 门禁保护的清理/删除按钮，测试后复位
      const prevRemoteAuth = sessionStore.useStore.getState().remoteAuth;
      const prevInitialRemoteAuth = sessionStore.useStore.getInitialState().remoteAuth;
      const localResolvedAuth = { resolved: true, isLocal: true, viaTunnel: false, accessProfile: null };
      sessionStore.useStore.getInitialState().remoteAuth = localResolvedAuth;
      sessionStore.useStore.setState({ remoteAuth: localResolvedAuth });
      let html;
      try {
        html = renderAutomationsPanel({});
      } finally {
        sessionStore.useStore.getInitialState().remoteAuth = prevInitialRemoteAuth;
        sessionStore.useStore.setState({ remoteAuth: prevRemoteAuth });
      }
      assert.ok(html.includes('data-testid="automations-panel"'));
      assert.ok(html.includes('data-testid="automation-run-item-run-live"'));
      assert.ok(html.includes('data-testid="run-cancel-run-live"'), '运行中卡片应渲染中止按钮');
      assert.ok(!html.includes('data-testid="run-archive-run-live"'), '运行中卡片不得渲染归档按钮');
      assert.ok(!html.includes('data-testid="run-toggle-read-run-live"'), '运行中卡片不得渲染已读按钮');

      assert.ok(html.includes('data-testid="automation-run-item-run-wt"'));
      assert.ok(html.includes('data-testid="run-open-session-run-wt"'));
      assert.ok(html.includes('data-testid="run-toggle-read-run-wt"'));
      assert.ok(html.includes('data-testid="run-archive-run-wt"'));
      assert.ok(html.includes('data-testid="run-retry-run-wt"'));
      assert.ok(html.includes('data-testid="run-clean-worktree-run-wt"'));
      assert.ok(!html.includes('data-testid="run-cancel-run-wt"'), '终态卡片不得渲染中止按钮');
      assert.ok(html.includes('无人值守模式已自动拦截 2 次'));
    });

    // 7. 审查修复回归：代理对安全截断、跨平台路径归一、skip 省略隐藏宽限与 once 跨 IANA 时区换算
    await check('7. 审查修复：代理对截断 <=120、Windows/POSIX 路径归一、skip 隐藏宽限隔离与 once 跨 IANA 时区互转', async () => {
      const { truncateNotifyBody, normalizeWorktreePath, useAutomationStore, setAutomationStoreAdapters } = automationStore;
      const {
        normalizePathCompare,
        zonedWallTimeToIso,
        formatDateTimeInTimeZone,
        buildAutomationSubmitPayload,
        validateAutomationForm,
      } = automationsPanel;

      // 7.1 truncateNotifyBody 代理对安全 + UTF-16 length <= 120
      const loneSurrogateRe = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
      const boundaryHit = `${'a'.repeat(118)}\u{1F680}tail`;
      const cutBoundary = truncateNotifyBody(boundaryHit, 120);
      assert.equal(cutBoundary.length, 119, '第 118..119 位命中非 BMP 字符时应退回码点边界加省略号');
      assert.equal(cutBoundary.endsWith('…'), true);
      assert.equal(loneSurrogateRe.test(cutBoundary), false, '不得产生孤立代理码元');

      const exactFit = `${'a'.repeat(117)}\u{1F680}tail`;
      const cutFit = truncateNotifyBody(exactFit, 120);
      assert.equal(cutFit.length, 120);
      assert.ok(cutFit.endsWith('\u{1F680}…'));
      assert.equal(loneSurrogateRe.test(cutFit), false);

      const allNonBmp = '\u{1F680}'.repeat(80);
      const cutAllNonBmp = truncateNotifyBody(allNonBmp, 120);
      assert.ok(cutAllNonBmp.length <= 120 && cutAllNonBmp.length > 0);
      assert.equal(loneSurrogateRe.test(cutAllNonBmp), false);

      // 7.2 跨平台路径比较：Windows 盘符大小写与尾斜杠归一，POSIX 保留大小写
      assert.equal(normalizePathCompare('C:\\Proj\\Sub\\'), normalizePathCompare('c:/proj/sub'));
      assert.equal(normalizePathCompare('C:\\'), normalizePathCompare('c:/'));
      assert.notEqual(normalizePathCompare('/srv/Repo'), normalizePathCompare('/srv/repo'), 'Linux/POSIX 路径须区分大小写');
      assert.equal(normalizePathCompare('/srv/Repo/'), '/srv/Repo');

      assert.equal(normalizeWorktreePath('D:\\WT\\auto-1\\'), normalizeWorktreePath('d:/wt/auto-1'));
      assert.notEqual(normalizeWorktreePath('/tmp/WT/auto-1'), normalizeWorktreePath('/tmp/wt/auto-1'));

      // cleanWorktree 同路径联动不误伤 POSIX 大小写不同目录，但精准匹配 Windows 盘符大小写与尾斜杠
      useAutomationStore.getState().reset();
      useAutomationStore.setState({
        runs: [
          { id: 'r-win-1', status: 'succeeded', archived: false, read: true, worktree: { path: 'C:\\Work-worktrees\\auto-a\\', status: 'retained' } },
          { id: 'r-win-2', status: 'succeeded', archived: false, read: true, worktree: { path: 'c:/work-worktrees/auto-a', status: 'retained' } },
          { id: 'r-posix-upper', status: 'succeeded', archived: false, read: true, worktree: { path: '/srv/Work-worktrees/auto-b', status: 'retained' } },
          { id: 'r-posix-lower', status: 'succeeded', archived: false, read: true, worktree: { path: '/srv/work-worktrees/auto-b', status: 'retained' } },
        ],
      });
      setAutomationStoreAdapters({
        fetch: async (url) => ({
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            run: url.includes('r-win-1')
              ? { id: 'r-win-1', status: 'succeeded', archived: false, read: true, worktree: { path: 'C:\\Work-worktrees\\auto-a', status: 'cleaned' } }
              : { id: 'r-posix-upper', status: 'succeeded', archived: false, read: true, worktree: { path: '/srv/Work-worktrees/auto-b/', status: 'cleaned' } },
          }),
        }),
      });
      await useAutomationStore.getState().cleanWorktree('r-win-1');
      assert.equal(useAutomationStore.getState().runs.find((r) => r.id === 'r-win-2').worktree.status, 'cleaned', 'Windows 大小写/尾斜杠同路径应同步置 cleaned');
      await useAutomationStore.getState().cleanWorktree('r-posix-upper');
      assert.equal(useAutomationStore.getState().runs.find((r) => r.id === 'r-posix-lower').worktree.status, 'retained', 'POSIX 不同大小写路径不得被误标 cleaned');
      setAutomationStoreAdapters(null);

      // 7.3 missedPolicy === 'skip' 不携带隐藏非法 graceWindowMinutes，且校验放行
      const skipForm = {
        name: '跳过宽限测试',
        cwd: 'C:\\Proj',
        prompt: '检查',
        scheduleType: 'cron',
        cronExpr: '0 9 * * *',
        timezone: 'Asia/Shanghai',
        permissionMode: 'default',
        sessionMode: 'new',
        executionEnv: 'local',
        worktreeBaseRef: '',
        missedPolicy: 'skip',
        graceWindowMinutes: 1, // 在 catch_up_once 填过非法值后切到 skip
        timeoutMinutes: 15,
        model: '',
      };
      assert.equal(validateAutomationForm(skipForm), null);
      const skipPayload = buildAutomationSubmitPayload(skipForm, { enabled: false });
      assert.equal('graceWindowMinutes' in skipPayload, false, 'skip 模式下不应发送隐藏的 graceWindowMinutes');

      const catchUpPayload = buildAutomationSubmitPayload({ ...skipForm, missedPolicy: 'catch_up_once', graceWindowMinutes: 60 }, { enabled: true });
      assert.equal(catchUpPayload.graceWindowMinutes, 60);

      // 7.4 once 跨 IANA 时区换算与回填（整小时、半小时、DST 夏令/冬令、秋季回拨取首次）
      assert.equal(zonedWallTimeToIso('2027-01-15T09:00', 'Asia/Shanghai'), '2027-01-15T01:00:00.000Z');
      assert.equal(zonedWallTimeToIso('2027-01-15T09:00', 'Asia/Kolkata'), '2027-01-15T03:30:00.000Z');
      assert.equal(zonedWallTimeToIso('2027-01-15T09:00', 'America/New_York'), '2027-01-15T14:00:00.000Z'); // EST UTC-5
      assert.equal(zonedWallTimeToIso('2027-07-15T09:00', 'America/New_York'), '2027-07-15T13:00:00.000Z'); // EDT UTC-4
      // 秋季回拨 2026-11-01 01:30 America/New_York：首次为 EDT (05:30Z)，次为 EST (06:30Z)，应取首次
      assert.equal(zonedWallTimeToIso('2026-11-01T01:30', 'America/New_York'), '2026-11-01T05:30:00.000Z');
      // 互逆回填：UTC ISO 按目标 IANA 时区格式化回 datetime-local
      assert.equal(formatDateTimeInTimeZone('2027-07-15T13:00:00.000Z', 'America/New_York'), '2027-07-15T09:00');
      assert.equal(formatDateTimeInTimeZone('2027-01-15T03:30:00.000Z', 'Asia/Kolkata'), '2027-01-15T09:00');
      // 非法时区安全回落不抛错
      assert.ok(zonedWallTimeToIso('2027-01-15T09:00', 'Invalid/Zone'));
      // submit payload 中 once 严格按表单选中时区换算
      const oncePayload = buildAutomationSubmitPayload({
        ...skipForm,
        scheduleType: 'once',
        runAtLocal: '2027-07-15T09:00',
        timezone: 'America/New_York',
      }, { enabled: true });
      assert.equal(oncePayload.runAt, '2027-07-15T13:00:00.000Z');
    });
  } finally {
    bundle.cleanup();
  }
}

console.log(`\ncheck-r300-automations-ui: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
