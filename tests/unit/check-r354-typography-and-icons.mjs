#!/usr/bin/env node
// r354 M1 全站四级字阶、三档正文行高、图标收敛与静态行高守卫（主方案 §5.2）
// Run: node tests/unit/check-r354-typography-and-icons.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const clientSrc = path.join(root, 'client', 'src');

const stripComments = (src) => src
  .replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, '')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

const CORE_44 = [
  // 左栏（3）
  'components/UnifiedSidebar.jsx',
  'components/SidebarQuickPanels.jsx',
  'components/SidebarUpdateControl.jsx',
  // 顶栏 / 首页 / 输入区（3）
  'App.jsx',
  'components/ChatInput.jsx',
  'components/SessionSelectors.jsx',
  // 消息流与工具卡（8）
  'components/TurnBubble.jsx',
  'components/MessageBubble.jsx',
  'components/TurnChangedFilesCard.jsx',
  'components/TurnArtifactsBar.jsx',
  'components/ToolCallCard.jsx',
  'components/tools/ToolCardShell.jsx',
  'components/tools/TaskCard.jsx',
  'components/tools/WorkflowCard.jsx',
  // 右侧面板与浮层（11）
  'components/FileExplorerPanel.jsx',
  'components/WorkBrowserPanel.jsx',
  'components/BrowserToolbar.jsx',
  'components/BrowserStartPage.jsx',
  'components/FileChangesPanel.jsx',
  'components/AutomationsPanel.jsx',
  'components/ArtifactsPanel.jsx',
  'components/ImagePanel.jsx',
  'components/AgentMonitorPanel.jsx',
  'components/SessionMonitorDrawer.jsx',
  'components/ChatLinkPopover.jsx',
  // 设置中心 18 页签与弹窗（23）
  'components/SettingsPanel.jsx',
  'components/BrowserSettingsTab.jsx',
  'components/ChatWebLinkModePicker.jsx',
  'components/MCPPanel.jsx',
  'components/SkillsPanel.jsx',
  'components/MarketPanel.jsx',
  'components/UsagePanel.jsx',
  'components/SettingsAboutTab.jsx',
  'components/TunnelSection.jsx',
  'components/CuGrants.jsx',
  'components/ComputerUseSettingsCard.jsx',
  'components/AgentsPanel.jsx',
  'components/MemoryPanel.jsx',
  'components/DiagnosticsSection.jsx',
  'components/RequestTraceSection.jsx',
  'components/RemoteHostsSection.jsx',
  'components/ProviderKeyPoolEditor.jsx',
  'components/ProviderPriceEditor.jsx',
  'components/ProviderThinkingEditor.jsx',
  'components/SettingsProjectsTab.jsx',
  'components/SettingsArchivedDataTab.jsx',
  'components/ProcessPanel.jsx',
  'components/XsForwardDialog.jsx',
];

const ZERO_SMALL_ICON_REQUIRED = new Set([
  ...CORE_44,
  'components/UsageCompactTrigger.jsx',
]);

// 主方案 §5.2 锁定的 48 个存量豁免文件上限（每文件只减不增，总计 <= 236）
const EXEMPT_SMALL_ICON_CAPS = {
  'components/ArtifactPreview.jsx': 33,
  'components/SideBranchUi.jsx': 23,
  'components/PermissionPrompt.jsx': 14,
  'components/OfficeMediaPreview.jsx': 12,
  'components/InlineCommentLayer.jsx': 10,
  'components/ChatInlineMedia.jsx': 9,
  'components/EnvCheckPanel.jsx': 9,
  'components/OnboardingWizard.jsx': 9,
  'components/BrowserAnnotationOverlay.jsx': 8,
  'components/ComposerContextChips.jsx': 7,
  'components/GitPluginInstallSection.jsx': 7,
  'components/McpForm.jsx': 7,
  'components/AtRefPanel.jsx': 6,
  'components/CliInstallerCard.jsx': 6,
  'components/MessageContextCards.jsx': 6,
  'components/SubagentView.jsx': 6,
  'components/SkinPanel.jsx': 5,
  'components/TerminalPanel.jsx': 5,
  'components/VisualAnnotationCanvas.jsx': 5,
  'components/tools/WorkflowSwimlane.jsx': 4,
  'components/BrowserImportModal.jsx': 3,
  'components/BtwWindow.jsx': 3,
  'components/DiffViewer.jsx': 3,
  'components/GoalBar.jsx': 3,
  'components/MessageList.jsx': 3,
  'components/BotControl.local.jsx': 2,
  'components/HomeUsage.jsx': 2,
  'components/ImageAnnotatablePreview.jsx': 2,
  'components/LocalDirectPreviewStage.jsx': 2,
  'components/NarrowPaneTabBar.jsx': 2,
  'components/PanelScopeContext.jsx': 2,
  'components/PendingAttachmentList.jsx': 2,
  'components/CodeBlock.jsx': 1,
  'components/FloatingAnnotationToolbar.jsx': 1,
  'components/FullDiskAccessModal.jsx': 1,
  'components/ModelFallbackNotice.jsx': 1,
  'components/ModelPickModal.jsx': 1,
  'components/PeerMessageBubble.jsx': 1,
  'components/SkillPreviewModal.jsx': 1,
  'components/SkillSecurityAuditModal.jsx': 1,
  'components/SlashCommandMenu.jsx': 1,
  'components/TodoPanel.jsx': 1,
  'components/tools/BashCard.jsx': 1,
  'components/tools/GrepGlobCard.jsx': 1,
  'components/tools/SkillCard.jsx': 1,
  'components/tools/WebCard.jsx': 1,
  'components/XsInbox.jsx': 1,
  'components/XsSessionControls.jsx': 1,
};

function walkJsFiles(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === 'generated' || ent.name === 'upstream') continue;
      walkJsFiles(p, out);
    } else if (/\.(js|jsx)$/.test(ent.name)) {
      out.push(p);
    }
  }
  return out;
}

function hexToRgb(hex) {
  const m = String(hex || '').trim().match(/^#([0-9a-f]{6})$/i);
  if (!m) throw new Error(`无效十六进制颜色: ${hex}`);
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function relLuminance(hex) {
  const [r, g, b] = hexToRgb(hex).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(a, b) {
  const la = relLuminance(a);
  const lb = relLuminance(b);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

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

const indexCss = fs.readFileSync(path.join(clientSrc, 'index.css'), 'utf8');

check('1. index.css 锁死四级语义字阶与三档正文行高（1.56 / 1.64 / 1.74）及 --lh-ui: 1.35', () => {
  assert.match(indexCss, /--fs-title:\s*1rem\s*;/, '缺少 --fs-title: 1rem');
  assert.match(indexCss, /--fs-prose:\s*0\.875rem\s*;/, '缺少 --fs-prose: 0.875rem');
  assert.match(indexCss, /--fs-ui:\s*0\.84375rem\s*;/, '缺少 --fs-ui: 0.84375rem');
  assert.match(indexCss, /--fs-meta:\s*0\.75rem\s*;/, '缺少 --fs-meta: 0.75rem');
  assert.match(indexCss, /--lh-ui:\s*1\.35\s*;/, '缺少 --lh-ui: 1.35');

  const compactBlock = indexCss.match(/html\[data-density="compact"\]\s*\{[^}]+\}/)?.[0] || '';
  const balancedBlock = indexCss.match(/html\[data-density="balanced"\]\s*\{[^}]+\}/)?.[0] || '';
  const relaxedBlock = indexCss.match(/html\[data-density="relaxed"\]\s*\{[^}]+\}/)?.[0] || '';
  const cVal = parseFloat(compactBlock.match(/--lh-prose:\s*([0-9.]+)/)?.[1] || 'NaN');
  const bVal = parseFloat(balancedBlock.match(/--lh-prose:\s*([0-9.]+)/)?.[1] || 'NaN');
  const rVal = parseFloat(relaxedBlock.match(/--lh-prose:\s*([0-9.]+)/)?.[1] || 'NaN');
  assert.equal(cVal, 1.56, `compact --lh-prose 应为 1.56，实得 ${cVal}`);
  assert.equal(bVal, 1.64, `balanced --lh-prose 应为 1.64，实得 ${bVal}`);
  assert.equal(rVal, 1.74, `relaxed --lh-prose 应为 1.74，实得 ${rVal}`);
  assert.ok(cVal >= 1.55 && rVal <= 1.75 && cVal < bVal && bVal < rVal, '三档行高须严格单调递增且落于 [1.55, 1.75]');
});

check('2. Icon.jsx 命名导出 Split 与 Info', () => {
  const iconSrc = stripComments(fs.readFileSync(path.join(clientSrc, 'components', 'Icon.jsx'), 'utf8'));
  assert.match(iconSrc, /\bSplit\b/, 'Icon.jsx 必须导出 Split');
  assert.match(iconSrc, /\bInfo\b/, 'Icon.jsx 必须导出 Info');
});

check('3. 16 类文件链接浅/深 32 色值两两唯一且全部通过 WCAG AA 数学对比度校验', () => {
  const tones = ['html', 'js', 'ts', 'jsx', 'py', 'rs', 'css', 'json', 'md', 'docx', 'xlsx', 'pdf', 'img', 'vid', 'sh', 'txt'];
  const codeBadgeTones = new Set(['js', 'ts', 'jsx', 'py', 'rs']);

  // 提取浅色 :root 与深色块中的 --cgui-ft-* 色值
  const darkMarker = indexCss.indexOf(':root[data-theme="dark"]');
  assert.ok(darkMarker > 0, 'index.css 缺少深色主题选择器 :root[data-theme="dark"]');
  // 找包含 --cgui-ft-html 的浅色区与深色区
  const lightMatches = new Map();
  const darkMatches = new Map();

  for (const tone of tones) {
    const re = new RegExp(`--cgui-ft-${tone}:\\s*(#[0-9a-fA-F]{6})\\s*;`, 'g');
    const found = [...indexCss.matchAll(re)].map((m) => m[1].toUpperCase());
    assert.ok(found.length >= 2, `index.css 缺少浅/深双模变量 --cgui-ft-${tone}（仅找到 ${found.length} 处）`);
    lightMatches.set(tone, found[0]);
    darkMatches.set(tone, found[1]);
  }

  const all32 = [...lightMatches.values(), ...darkMatches.values()];
  assert.equal(new Set(all32).size, 32, `浅/深 32 色值必须两两唯一，实际去重后仅 ${new Set(all32).size} 个`);

  for (const tone of tones) {
    const lHex = lightMatches.get(tone);
    const dHex = darkMatches.get(tone);
    const minLight = codeBadgeTones.has(tone) ? 4.5 : 3.7;
    const minDarkBase = codeBadgeTones.has(tone) ? 4.5 : 3.7;
    const crLight = contrastRatio(lHex, '#FFFFFF');
    const crDark1 = contrastRatio(dHex, '#18181A');
    const crDark2 = contrastRatio(dHex, '#2E3440');
    assert.ok(crLight >= minLight, `浅色 --cgui-ft-${tone} (${lHex}) 对比度 ${crLight.toFixed(2)} < ${minLight}`);
    assert.ok(crDark1 >= minDarkBase, `深色 --cgui-ft-${tone} (${dHex}) 对 #18181A 对比度 ${crDark1.toFixed(2)} < ${minDarkBase}`);
    assert.ok(crDark2 >= minDarkBase, `深色 --cgui-ft-${tone} (${dHex}) 对 #2E3440 对比度 ${crDark2.toFixed(2)} < ${minDarkBase}`);
  }
});

check('4. 44 个 M1 核心文件 + UsageCompactTrigger.jsx 零 size={8..12}，其余全仓零新增且 48 豁免文件只减不增（<=236）', () => {
  const allTargets = [
    path.join(clientSrc, 'App.jsx'),
    ...walkJsFiles(path.join(clientSrc, 'components')),
  ];
  const SMALL_ICON_RE = /\bsize=\{(?:8|9|10|11|12)\}/g;
  const coreViolations = [];
  const exemptViolations = [];
  const unexpectedViolations = [];
  let exemptTotal = 0;

  for (const abs of allTargets) {
    const rel = path.relative(clientSrc, abs).replace(/\\/g, '/');
    const code = stripComments(fs.readFileSync(abs, 'utf8'));
    const count = (code.match(SMALL_ICON_RE) || []).length;
    if (ZERO_SMALL_ICON_REQUIRED.has(rel)) {
      if (count > 0) coreViolations.push(`${rel}: ${count}`);
    } else if (Object.hasOwn(EXEMPT_SMALL_ICON_CAPS, rel)) {
      exemptTotal += count;
      if (count > EXEMPT_SMALL_ICON_CAPS[rel]) {
        exemptViolations.push(`${rel}: ${count} > 上限 ${EXEMPT_SMALL_ICON_CAPS[rel]}`);
      }
    } else if (count > 0) {
      unexpectedViolations.push(`${rel}: ${count}（非豁免文件禁止新增 size={8..12}）`);
    }
  }

  assert.deepEqual(coreViolations, [], `M1 核心文件残留 size={8..12}:\n${coreViolations.join('\n')}`);
  assert.deepEqual(unexpectedViolations, [], `非豁免文件新增 size={8..12}:\n${unexpectedViolations.join('\n')}`);
  assert.deepEqual(exemptViolations, [], `存量豁免文件超出上限:\n${exemptViolations.join('\n')}`);
  assert.ok(exemptTotal <= 236, `豁免文件存量小图标总数 ${exemptTotal} 超过 236 上限`);
});

check('5. 44 个 M1 核心文件静态行高守卫：拒绝 leading-none / <1.15 写法，全量 text-[length:var(--fs-*)] 均具备合法行高', () => {
  const FORBIDDEN_LOW_LEADING_RE = /\bleading-(?:none|3)\b|\bleading-\[(?:1|1\.0\d*|1\.1[0-4]?)\]/;
  const VALID_LEADING_RE = /\bleading-(?:tight|snug|normal|relaxed|loose|5|6|7|8|9|10)\b|\bleading-\[var\(--lh-(?:ui|prose)\)\]|\bleading-\[(?:1\.1[5-9]|1\.[2-9]\d*|[2-9](?:\.\d+)?)\]/;
  const lowHits = [];
  const missingHits = [];

  for (const rel of CORE_44) {
    const abs = path.join(clientSrc, rel);
    const raw = fs.readFileSync(abs, 'utf8');
    const lines = raw.split('\n');
    lines.forEach((line, idx) => {
      const t = line.trim();
      if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*') || t.startsWith('{/*')) return;
      const codeOnly = line.replace(/(^|[^:'"`])\/\/.*$/, '$1');
      if (FORBIDDEN_LOW_LEADING_RE.test(codeOnly)) {
        lowHits.push(`${rel}:${idx + 1}: ${t.slice(0, 100)}`);
      }
      if (/text-\[length:var\(--fs-/.test(codeOnly)) {
        const win = lines.slice(Math.max(0, idx - 2), Math.min(lines.length, idx + 3)).join(' ');
        if (!VALID_LEADING_RE.test(win)) {
          missingHits.push(`${rel}:${idx + 1}: ${t.slice(0, 100)}`);
        }
      }
    });
  }

  assert.deepEqual(lowHits, [], `发现禁止的低行高写法（leading-none / <1.15）:\n${lowHits.join('\n')}`);
  assert.deepEqual(missingHits, [], `发现缺少合法 leading-*（>=1.15）的 --fs-* 文本元素:\n${missingHits.join('\n')}`);
});

check('6. 全仓零裸 text-[var(--fs-*)] 与零 <12px 费眼微字类', () => {
  const allJs = walkJsFiles(clientSrc);
  const BAD_FS_RE = /\btext-\[var\(--fs-/;
  const TINY_RE = /\btext-\[(?:9|10(?:\.5)?|11)px\]|\btext-\[0\.(?:625|6875)rem\]/;
  const badFs = [];
  const tiny = [];

  for (const abs of allJs) {
    const rel = path.relative(root, abs).replace(/\\/g, '/');
    const lines = fs.readFileSync(abs, 'utf8').split('\n');
    lines.forEach((line, idx) => {
      const t = line.trim();
      if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*') || t.startsWith('{/*')) return;
      if (BAD_FS_RE.test(line)) badFs.push(`${rel}:${idx + 1}`);
      if (TINY_RE.test(line)) tiny.push(`${rel}:${idx + 1}`);
    });
  }

  assert.deepEqual(badFs, [], `发现裸 text-[var(--fs-*)]:\n${badFs.join('\n')}`);
  assert.deepEqual(tiny, [], `发现 <12px 微字类:\n${tiny.join('\n')}`);
});

console.log(`\ncheck-r354-typography-and-icons: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
