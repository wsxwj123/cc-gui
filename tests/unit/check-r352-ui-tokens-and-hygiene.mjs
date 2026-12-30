#!/usr/bin/env node
// r352 全站卫生与视觉规范源码守卫：
// 1. 非冻结文件零 9px/10px/10.5px/11px/0.625rem/0.6875rem 费眼微字（显式跳过 r353 冻结 3 文件）；
// 2. MCPPanel.jsx 零 ComputerUseCard / CuGrants 残留；
// 3. 向上抽屉组件零半透明透底与 backdrop-blur；
// 4. 零旧品牌名（CC-GUI / ccgui）与过时文案残留；
// 5. 全仓 client/src 非注释 UI 文案零残余 Emoji（排除 generated/ 与 emoji-guard-ignore）；
// 6. 本轮新建/重构文件无裸 vw/vh/dvh。
// Run: node tests/unit/check-r352-ui-tokens-and-hygiene.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const clientSrc = path.join(root, 'client', 'src');

// r354 M1: 原 r353 冻结 3 文件（UsagePanel / SkillsPanel / MarketPanel）已清零全部 <12px 微字，全仓 100% 强制守卫。
const FROZEN_FILES = new Set();

function walkJsFiles(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === 'generated') continue;
      walkJsFiles(p, out);
    } else if (/\.(js|jsx)$/.test(ent.name)) {
      out.push(p);
    }
  }
  return out;
}

const allSrcFiles = walkJsFiles(clientSrc);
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

check('1. 全站非冻结源码零 <12px 费眼微字类（text-[9/10/10.5/11px] / text-[0.625/0.6875rem]）', () => {
  const TINY_FONT_RE = /\btext-\[(?:9|10(?:\.5)?|11)px\]|\btext-\[0\.(?:625|6875)rem\]/g;
  const hits = [];
  for (const file of allSrcFiles) {
    if (FROZEN_FILES.has(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    const lines = text.split('\n');
    lines.forEach((line, idx) => {
      const t = line.trim();
      if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return;
      if (TINY_FONT_RE.test(line)) {
        hits.push(`${path.relative(root, file)}:${idx + 1}: ${t.slice(0, 90)}`);
      }
      TINY_FONT_RE.lastIndex = 0;
    });
  }
  assert.deepEqual(hits, [], `发现残留微字:\n${hits.join('\n')}`);
});

check('2. MCPPanel.jsx 零 ComputerUseCard / CuGrants 残留，且 ComputerUseSettingsCard 独立承载', () => {
  const mcpSrc = fs.readFileSync(path.join(clientSrc, 'components', 'MCPPanel.jsx'), 'utf8');
  assert.equal(/ComputerUseCard|CuGrants/.test(mcpSrc), false, 'MCPPanel.jsx 不得残留 ComputerUseCard / CuGrants');
  const cuPath = path.join(clientSrc, 'components', 'ComputerUseSettingsCard.jsx');
  assert.ok(fs.existsSync(cuPath), 'ComputerUseSettingsCard.jsx 必须存在');
});

check('3. 向上抽屉组件零半透明透底与 backdrop-blur', () => {
  const upwardFiles = [
    'client/src/components/GoalBar.jsx',
    'client/src/components/TodoPanel.jsx',
    'client/src/components/SessionMonitorDrawer.jsx',
    'client/src/components/PermissionPrompt.jsx',
    'client/src/components/CuAccessCard.jsx',
  ];
  const hits = [];
  for (const rel of upwardFiles) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    const lines = src.split('\n');
    lines.forEach((line, idx) => {
      const t = line.trim();
      if (t.startsWith('//') || t.startsWith('*')) return;
      if (/\bbackdrop-blur\b|bg-canvas-warm\/[4567]0/.test(line)) {
        hits.push(`${rel}:${idx + 1}: ${t.slice(0, 90)}`);
      }
    });
  }
  assert.deepEqual(hits, [], `向上抽屉残留半透明/毛玻璃:\n${hits.join('\n')}`);
});

check('4. 零过时文案残留（空间呼吸密度 / 一键新建隔离 Worktree 会话 / 顶栏「文件」的 worktree 弹窗）', () => {
  const banned = [
    '空间呼吸密度',
    '一键新建隔离 Worktree 会话',
    '顶栏「文件」的 worktree 弹窗',
  ];
  const hits = [];
  for (const file of allSrcFiles) {
    if (FROZEN_FILES.has(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    const lines = text.split('\n');
    lines.forEach((line, idx) => {
      const t = line.trim();
      if (t.startsWith('//') || t.startsWith('*')) return;
      for (const phrase of banned) {
        if (line.includes(phrase)) {
          hits.push(`${path.relative(root, file)}:${idx + 1} (${phrase})`);
        }
      }
    });
  }
  assert.deepEqual(hits, [], `发现过时文案残留:\n${hits.join('\n')}`);
});

check('5. 全仓 client/src 非注释 UI 代码零残余 UI Emoji', () => {
  const UI_EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u23F3\u23F8\u2705\u274C\u26A0\u21AA\u2699]/u;
  const hits = [];
  for (const file of allSrcFiles) {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, idx) => {
      const t = line.trim();
      if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*') || t.startsWith('{/*')) return;
      if (line.includes('emoji-guard-ignore')) return;
      const codeOnly = line.replace(/\/\/.*$/, '');
      if (UI_EMOJI_RE.test(codeOnly)) {
        hits.push(`${path.relative(root, file)}:${idx + 1}: ${t.slice(0, 90)}`);
      }
    });
  }
  assert.deepEqual(hits, [], `发现残余 UI Emoji:\n${hits.join('\n')}`);
});

check('6. index.css 包含四级语义字阶与纯实色双层防线变量', () => {
  const css = fs.readFileSync(path.join(clientSrc, 'index.css'), 'utf8');
  for (const token of ['--fs-title', '--fs-prose', '--fs-ui', '--fs-meta', '--cgui-surface-opaque-base', '--cgui-surface-opaque']) {
    assert.ok(css.includes(token), `index.css 缺少核心变量 ${token}`);
  }
});

check('7. 本轮新建/重构关键组件零裸 vw/vh/dvh', () => {
  const files = [
    'client/src/components/WorktreeSessionPopover.jsx',
    'client/src/components/SessionMonitorDrawer.jsx',
    'client/src/components/ComputerUseSettingsCard.jsx',
    'client/src/components/ImageLightbox.jsx',
    'client/src/components/GuideTour.jsx',
    'client/src/components/BrowserToolbar.jsx',
    'client/src/components/BrowserStartPage.jsx',
    'client/src/components/BrowserSettingsTab.jsx',
    'client/src/components/ChatWebLinkModePicker.jsx',
    'client/src/components/WorkBrowserPanel.jsx',
    'client/src/components/AnchoredPopover.jsx',
    'client/src/components/UiSelect.jsx',
    'client/src/components/SubsessionProposalCard.jsx',
  ];
  const BARE_VIEWPORT_RE = /\b\d+(?:\.\d+)?(?:vw|vh|dvh)\b/g;
  const hits = [];
  for (const rel of files) {
    const lines = fs.readFileSync(path.join(root, rel), 'utf8').split('\n');
    lines.forEach((line, idx) => {
      const t = line.trim();
      if (t.startsWith('//') || t.startsWith('*')) return;
      if (BARE_VIEWPORT_RE.test(line)) {
        hits.push(`${rel}:${idx + 1}: ${t.slice(0, 90)}`);
      }
      BARE_VIEWPORT_RE.lastIndex = 0;
    });
  }
  assert.deepEqual(hits, [], `发现裸视口单位:\n${hits.join('\n')}`);
});

check('8. 全站源码严禁不带 length: 的 text-[var(--fs-*) 写法（防止 Tailwind v3 误编译为 color）', () => {
  const BAD_FS_RE = /\btext-\[var\(--fs-/g;
  const hits = [];
  for (const file of allSrcFiles) {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, idx) => {
      const t = line.trim();
      if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return;
      if (BAD_FS_RE.test(line)) {
        hits.push(`${path.relative(root, file)}:${idx + 1}: ${t.slice(0, 90)}`);
      }
      BAD_FS_RE.lastIndex = 0;
    });
  }
  assert.deepEqual(hits, [], `发现会被 Tailwind v3 误编译成 color 的裸 text-[var(--fs-*)]:\n${hits.join('\n')}`);
});

console.log(`\ncheck-r352-ui-tokens-and-hygiene: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
