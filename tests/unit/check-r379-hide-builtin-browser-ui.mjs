#!/usr/bin/env node
// r379 白盒单元测试：验证单一 Feature Flag BUILTIN_BROWSER_UI_ENABLED = false 完整隐藏全部内置浏览器前端入口，
// 自动清洗历史 localStorage 残留，保留底层组件/后端路由零删除，且不影响本地 HTML 预览与打开所在路径。
// Run: node tests/unit/check-r379-hide-builtin-browser-ui.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BUILTIN_BROWSER_UI_ENABLED,
  CANVAS_PANEL_IDS,
  DEFAULT_PINNED_PANELS,
  EXPANDABLE_PANEL_IDS,
  PANEL_META,
  SETTINGS_SHORTCUT_IDS,
  STORAGE_KEY_PINNED_PANELS,
  STORAGE_KEY_PINNED_PANELS_SCHEMA,
  PINNED_PANELS_SCHEMA_VERSION,
  TOOL_PANEL_IDS,
  canExpandPanelToMain,
  readPinnedPanels,
  sanitizePinnedPanels,
} from '../../client/src/utils/layoutBudget.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CLIENT_DIR = path.join(ROOT, 'client');
const requireCjs = createRequire(import.meta.url);

let pass = 0;
let fail = 0;
async function check(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    fail += 1;
    console.error(`  ✗ ${name}\n      ${err?.stack || err?.message || err}`);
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

console.log('r379-hide-builtin-browser-ui 白盒单元测试');

await check('1. layoutBudget 单一真源 BUILTIN_BROWSER_UI_ENABLED === false，排除 browser 且保留 PANEL_META.browser', () => {
  assert.equal(BUILTIN_BROWSER_UI_ENABLED, false);
  assert.deepEqual([...CANVAS_PANEL_IDS], ['files', 'automations', 'term', 'changes', 'artifacts', 'image']);
  assert.equal(CANVAS_PANEL_IDS.includes('browser'), false);
  assert.equal(TOOL_PANEL_IDS.length, 6 + SETTINGS_SHORTCUT_IDS.length);
  assert.equal(TOOL_PANEL_IDS.length, 11);
  assert.equal(TOOL_PANEL_IDS.includes('browser'), false);
  assert.deepEqual([...DEFAULT_PINNED_PANELS], ['files', 'automations']);
  assert.equal(DEFAULT_PINNED_PANELS.includes('browser'), false);
  assert.deepEqual([...EXPANDABLE_PANEL_IDS], ['term', 'changes', 'artifacts']);
  assert.equal(EXPANDABLE_PANEL_IDS.includes('browser'), false);
  assert.equal(canExpandPanelToMain('browser'), false);
  assert.ok(PANEL_META.browser && PANEL_META.browser.id === 'browser', '须保留 PANEL_META.browser 防止空引用');
});

await check('2. sanitizePinnedPanels 与 readPinnedPanels 自动清洗历史 browser/preview 残留并写回 localStorage', () => {
  assert.deepEqual(sanitizePinnedPanels(['files', 'browser', 'preview']), ['files']);
  assert.deepEqual(sanitizePinnedPanels(['browser']), ['files', 'automations']);
  assert.deepEqual(sanitizePinnedPanels(['preview']), ['files', 'automations']);
  assert.deepEqual(sanitizePinnedPanels(['browser', 'preview']), ['files', 'automations']);
  assert.deepEqual(sanitizePinnedPanels([]), [], '用户显式 0 格空态 [] 应原样保留');

  const st1 = makeMemoryStorage({
    [STORAGE_KEY_PINNED_PANELS]: JSON.stringify(['files', 'automations', 'browser']),
    [STORAGE_KEY_PINNED_PANELS_SCHEMA]: PINNED_PANELS_SCHEMA_VERSION,
  });
  assert.deepEqual(readPinnedPanels(st1), ['files', 'automations']);
  assert.equal(st1.getItem(STORAGE_KEY_PINNED_PANELS), JSON.stringify(['files', 'automations']));

  const stOnlyBrowser = makeMemoryStorage({
    [STORAGE_KEY_PINNED_PANELS]: JSON.stringify(['browser', 'preview']),
    [STORAGE_KEY_PINNED_PANELS_SCHEMA]: PINNED_PANELS_SCHEMA_VERSION,
  });
  assert.deepEqual(readPinnedPanels(stOnlyBrowser), ['files', 'automations']);
  assert.equal(stOnlyBrowser.getItem(STORAGE_KEY_PINNED_PANELS), JSON.stringify(['files', 'automations']));
});

await check('3. 6 个前端消费文件源码接线核查（消费 BUILTIN_BROWSER_UI_ENABLED 且保留底层实现零删除）', () => {
  const settingsSrc = fs.readFileSync(path.join(ROOT, 'client/src/components/SettingsPanel.jsx'), 'utf8');
  assert.ok(settingsSrc.includes("import { BUILTIN_BROWSER_UI_ENABLED } from '../utils/layoutBudget.js';"));
  assert.ok(/SETTINGS_GROUPS[\s\S]*BUILTIN_BROWSER_UI_ENABLED[\s\S]*id:\s*'browser'/.test(settingsSrc));
  assert.ok(/SETTINGS_INDEX[\s\S]*\.filter\(\(it\) => BUILTIN_BROWSER_UI_ENABLED \|\| \(it\.tab !== 'browser' && it\.id !== 'set-chat-web-link-mode'\)\)/.test(settingsSrc));
  assert.ok(settingsSrc.includes('placeholder={`搜索 ${SETTINGS_GROUPS.reduce((n, g) => n + g.items.length, 0)} 项设置…`}'));
  assert.ok(/case 'browser':[\s\S]{0,120}BUILTIN_BROWSER_UI_ENABLED\s*\?/.test(settingsSrc));
  assert.ok(/BUILTIN_BROWSER_UI_ENABLED && \(\s*<div id="set-chat-web-link-mode"><ChatWebLinkModePicker \/><\/div>/.test(settingsSrc));

  const popoverSrc = fs.readFileSync(path.join(ROOT, 'client/src/components/ChatLinkPopover.jsx'), 'utf8');
  assert.ok(popoverSrc.includes("import { BUILTIN_BROWSER_UI_ENABLED } from '../utils/layoutBudget.js';"));
  assert.ok(/if \(!BUILTIN_BROWSER_UI_ENABLED\) \{\s*openExternalUrl\(classified\.url\);\s*return;\s*\}/.test(popoverSrc));

  const previewSrc = fs.readFileSync(path.join(ROOT, 'client/src/components/ArtifactPreview.jsx'), 'utf8');
  assert.ok(previewSrc.includes("import { BUILTIN_BROWSER_UI_ENABLED } from '../utils/layoutBudget.js';"));
  assert.ok(previewSrc.includes('const canOpenLocalInBrowser = Boolean(BUILTIN_BROWSER_UI_ENABLED && isHtml && filePath && /\\.html?$/i.test(filePath));'));
  assert.ok(previewSrc.includes('const canOpenDockInBrowser = Boolean(BUILTIN_BROWSER_UI_ENABLED && isHtml && dockFilePath && /\\.html?$/i.test(dockFilePath));'));
  assert.ok(previewSrc.includes('data-testid="artifact-preview-reveal-btn"'), '须完整保留打开所在路径按钮');
  assert.ok(previewSrc.includes('data-testid="html-preview-annotate-toggle"'), '须完整保留 HTML 沙箱标注元素功能');

  const appSrc = fs.readFileSync(path.join(ROOT, 'client/src/App.jsx'), 'utf8');
  assert.ok(/import \{[\s\S]*BUILTIN_BROWSER_UI_ENABLED[\s\S]*\} from '\.\/utils\/layoutBudget\.js';/.test(appSrc));
  assert.ok(appSrc.includes("(!BUILTIN_BROWSER_UI_ENABLED && norm === 'browser')"));
  assert.ok(/if \(!BUILTIN_BROWSER_UI_ENABLED && target === 'browser'\)/.test(appSrc));
  assert.ok(/appOpenInBrowserHandlerRef\.current = \(ev\) => \{\s*if \(!BUILTIN_BROWSER_UI_ENABLED\) return;/.test(appSrc));
  assert.ok(/if \(!BUILTIN_BROWSER_UI_ENABLED && id === 'browser'\) return;/.test(appSrc));
  assert.ok(appSrc.includes("(BUILTIN_BROWSER_UI_ENABLED || id !== 'browser')"), 'MobileMenu 须同步过滤 browser 入口');

  const tourSrc = fs.readFileSync(path.join(ROOT, 'client/src/components/GuideTour.jsx'), 'utf8');
  assert.ok(tourSrc.includes("import { BUILTIN_BROWSER_UI_ENABLED } from '../utils/layoutBudget.js';"));

  // 底层实现零删除核查
  for (const rel of [
    'client/src/components/WorkBrowserPanel.jsx',
    'client/src/components/BrowserSettingsTab.jsx',
    'client/src/components/BrowserToolbar.jsx',
    'client/src/components/BrowserStartPage.jsx',
    'client/src/components/ChatWebLinkModePicker.jsx',
    'server/routes/managed-browser.js',
    'server/routes/web-preview.js',
  ]) {
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `底层实现文件不得删除: ${rel}`);
  }
});

await check('4. 运行时导出校验：SettingsPanel（6 组 17 项 + normalizeSettingsTab 回退）与 GuideTour（无浏览器文案）', async () => {
  let esbuild;
  try {
    esbuild = requireCjs(path.join(CLIENT_DIR, 'node_modules/esbuild'));
  } catch {
    return;
  }
  const work = mkdtempSync(path.join(tmpdir(), 'cgui-r379-ui-'));
  try {
    const entry = path.join(work, 'entry.jsx');
    const src = (p) => JSON.stringify(path.join(CLIENT_DIR, 'src', p));
    writeFileSync(entry, [
      `export { SETTINGS_GROUPS, VALID_SETTINGS_TABS, normalizeSettingsTab, tabOf } from ${src('components/SettingsPanel.jsx')};`,
      `export { GUIDE_TOUR_STEPS } from ${src('components/GuideTour.jsx')};`,
    ].join('\n'));

    await esbuild.build({
      entryPoints: [entry],
      bundle: true,
      format: 'cjs',
      platform: 'node',
      outfile: path.join(work, 'bundle.cjs'),
      jsx: 'automatic',
      nodePaths: [path.join(CLIENT_DIR, 'node_modules')],
      logLevel: 'silent',
      loader: { '.js': 'jsx', '.css': 'empty', '.svg': 'empty', '.png': 'empty' },
    });

    const mod = requireCjs(path.join(work, 'bundle.cjs'));
    assert.equal(mod.SETTINGS_GROUPS.length, 6);
    const totalItems = mod.SETTINGS_GROUPS.reduce((n, g) => n + g.items.length, 0);
    assert.equal(totalItems, 17, `关闭内置浏览器 UI 时设置中心应为 17 项，实得 ${totalItems}`);
    assert.equal(mod.VALID_SETTINGS_TABS.has('browser'), false);
    assert.equal(mod.normalizeSettingsTab('browser'), 'general');
    assert.equal(mod.tabOf('set-browser-homepage'), 'general');
    assert.equal(mod.tabOf('set-chat-web-link-mode'), 'general');

    const step1 = mod.GUIDE_TOUR_STEPS.find((s) => s.id === 'sidebar');
    const step5 = mod.GUIDE_TOUR_STEPS.find((s) => s.id === 'right-panel');
    assert.ok(step1 && !step1.desc.includes('浏览器'), `板块 1/5 不得含「浏览器」: ${step1?.desc}`);
    assert.ok(step1.desc.includes('文件 / 自动化'), `板块 1/5 须反映默认常驻两项: ${step1.desc}`);
    assert.ok(step5 && !step5.desc.includes('浏览器'), `板块 5/5 不得含「浏览器」: ${step5?.desc}`);
    assert.ok(step5.desc.includes('17 项配置'), `板块 5/5 须反映 17 项配置: ${step5.desc}`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

console.log(`\ncheck-r379-hide-builtin-browser-ui: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
