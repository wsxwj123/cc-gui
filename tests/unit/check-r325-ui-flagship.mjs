#!/usr/bin/env node
// r325 旗舰原生 1× UI 彻底重构综合白盒单元测试：
//   1. 模块 1：字号迁移状态机与文档应用（fontScale.js）
//   2. 模块 6：默认 + 前 9 套精选主题共 20 个明暗变体数学 WCAG 2.1 对比度与画布色唯一性验算
//   3. 模块 2：明文直列导航元数据、数据清洗与老用户兼容（layoutBudget.js）
//   4. 模块 5：紧凑用量格式化边界（usageFormat.js）与无尾点校验
//   5. 模块 9：会话监控双独立折叠分组状态机（sessionMonitorState.js）
//   6. 模块 10：模型思考强度能力回落与 EFFORT_LEVELS 跨文件一致性（effortCaps.js）
// Run: node tests/unit/check-r325-ui-flagship.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  FONT_SCALES,
  FONT_SCALE_STORAGE_KEY,
  FONT_SCALE_SCHEMA_KEY,
  FONT_SCALE_SCHEMA_VERSION,
  resolveAndMigrateFontScale,
  applyFontScaleToDocument,
} from '../../client/src/utils/fontScale.js';
import {
  BUILTIN_BROWSER_UI_ENABLED,
  DEFAULT_PINNED_PANELS,
  TOOL_PANEL_IDS,
  PANEL_META,
  STORAGE_KEY_PINNED_PANELS,
  readPinnedPanels,
  writePinnedPanels,
} from '../../client/src/utils/layoutBudget.js';
import { formatCompactCount, shortUsageModel } from '../../client/src/utils/usageFormat.js';
import {
  createSessionMonitorState,
  reconcileSessionMonitorState,
  toggleGroupState,
} from '../../client/src/utils/sessionMonitorState.js';
import {
  EFFORT_ORDER,
  EFFORT_LEVELS,
  effortCapsFor,
  effortSourceNote,
  effortAllowed,
  effortMemoryKey,
  resolveEffortOnModelChange,
  sanitizeGlobalEffort,
  readGlobalEffort,
  sanitizeEffortBySession,
  readEffortBySession,
  readOwnEffort,
  sanitizeCustomModels,
  readCustomModels,
} from '../../client/src/utils/effortCaps.js';
import { mergeSyncedMap, pushLocalOnlyKeys } from '../../client/src/utils/sessionSync.js';
import {
  stripWorkspaceTrailingSlash,
  normalizeWorkspacePathForCompare,
  normalizeComparePath,
} from '../../client/src/utils/projectPanel.js';
import { THEME_FAMILIES } from '../../client/src/stores/sessionStore.js';
import { makeProviderModelGuard, resolveSendModel } from '../../client/src/utils/routing.js';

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

function makeStorage(initial = {}) {
  const m = new Map(Object.entries(initial).map(([k, v]) => [k, String(v)]));
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); },
    dump: () => Object.fromEntries(m),
  };
}

// ── 1. 模块 1：字号迁移状态机 ──────────────────────────────────────────
check('M1-1 四档 FONT_SCALES 精确为 0.9 / 1 / 1.125 / 1.25', () => {
  assert.deepEqual(FONT_SCALES.map((s) => s.value), [0.9, 1, 1.125, 1.25]);
  assert.equal(FONT_SCALE_SCHEMA_VERSION, 'v2-1x');
});

check('M1-2 老用户字号幂等迁移映射 + 脏值自愈', () => {
  for (const [legacy, want] of [
    ['0.9', 0.9],
    ['1.0', 0.9],
    ['1.15', 1],
    ['1.2', 1],
    ['1.35', 1.25],
    ['1.45', 1.25],
    ['not-a-number', 1],
    ['9.9', 1],
    ['0.1', 1],
  ]) {
    const st = makeStorage({ [FONT_SCALE_STORAGE_KEY]: legacy });
    const first = resolveAndMigrateFontScale(st);
    assert.equal(first, want, `legacy=${legacy} 应迁移为 ${want}`);
    assert.equal(st.getItem(FONT_SCALE_SCHEMA_KEY), 'v2-1x', '迁移后写入 schema 哨兵');
    assert.equal(Number(st.getItem(FONT_SCALE_STORAGE_KEY)), want, '迁移后写回标准新值');
    // 幂等二次执行
    assert.equal(resolveAndMigrateFontScale(st), want, `legacy=${legacy} 二次执行应幂等`);
  }
  // 全新用户无历史记录 → 默认 1
  const fresh = makeStorage({});
  assert.equal(resolveAndMigrateFontScale(fresh), 1);
  assert.equal(fresh.getItem(FONT_SCALE_SCHEMA_KEY), 'v2-1x');
  // 已含哨兵的 1.125 不被二次迁移
  const v2 = makeStorage({ [FONT_SCALE_STORAGE_KEY]: '1.125', [FONT_SCALE_SCHEMA_KEY]: 'v2-1x' });
  assert.equal(resolveAndMigrateFontScale(v2), 1.125);
});

check('M1-3 applyFontScaleToDocument 拆除 html.zoom、锁 --ui-zoom=1 并写 rem 基准', () => {
  const props = new Map();
  const attrs = new Map();
  const docEl = {
    style: {
      zoom: '1.2',
      fontSize: '',
      setProperty: (k, v) => props.set(k, v),
    },
    setAttribute: (k, v) => attrs.set(k, v),
  };
  applyFontScaleToDocument(1.125, { documentElement: docEl });
  assert.equal(docEl.style.zoom, '', '必须清除遗留 html.style.zoom');
  assert.equal(props.get('--ui-zoom'), '1', '必须锁 --ui-zoom: 1');
  assert.equal(docEl.style.fontSize, '18px', '1.125 × 16px = 18px');
  assert.equal(attrs.get('data-cgui-font-scale'), 'lg');
});

// ── 2. 模块 6：20 个明暗变体数学 WCAG 2.1 验算 ──────────────────────────
function parseHex(hex) {
  const m = String(hex || '').trim().match(/^#([0-9a-f]{6})$/i);
  assert.ok(m, `非法十六进制色值: ${hex}`);
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function srgbToLin(c) {
  const s = c / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}
function luminance([r, g, b]) {
  return 0.2126 * srgbToLin(r) + 0.7152 * srgbToLin(g) + 0.0722 * srgbToLin(b);
}
function contrastRatio(fgHex, bgHex) {
  const l1 = luminance(parseHex(fgHex));
  const l2 = luminance(parseHex(bgHex));
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}
function mixSrgb(hexA, pctA, hexB) {
  const a = parseHex(hexA);
  const b = parseHex(hexB);
  const w = pctA / 100;
  const r = Math.round(a[0] * w + b[0] * (1 - w));
  const g = Math.round(a[1] * w + b[1] * (1 - w));
  const bl = Math.round(a[2] * w + b[2] * (1 - w));
  return `#${[r, g, bl].map((x) => x.toString(16).padStart(2, '0')).join('')}`;
}
function extractBlockVars(css, selector) {
  const idx = css.indexOf(selector);
  assert.ok(idx >= 0, `在 index.css 中找不到选择器: ${selector}`);
  const open = css.indexOf('{', idx);
  let depth = 0;
  let end = -1;
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) { end = i; break; }
    }
  }
  assert.ok(end > open, `选择器块未闭合: ${selector}`);
  const body = css.slice(open + 1, end);
  const vars = {};
  for (const m of body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    vars[m[1]] = m[2].trim();
  }
  return vars;
}

const TOP9_FAMILIES = [
  'porcelain-teal',
  'indigo-studio',
  'moss-pine',
  'vermilion-ink',
  'amber-slate',
  'mist-plum',
  'glacier-cobalt',
  'titanium-mono',
  'espresso-copper',
];

check('M6-1 默认 + 前 9 套精选家族共 20 变体画布色两两唯一且全部通过 WCAG 2.1 数学对比度验算', () => {
  const css = read('client/src/index.css');
  // 校验 --cg-code-bg 仍按 4.5% ink + canvas 派生
  assert.match(css, /--cg-code-bg:\s*color-mix\(in srgb,\s*var\(--color-ink\) 4\.5%,\s*var\(--color-canvas\)\);/);

  const themeVars = extractBlockVars(css, '@theme {');
  const rootExtraVars = extractBlockVars(css, ':root {\n  color-scheme: light;');
  const rootVars = { ...themeVars, ...rootExtraVars };
  const darkVars = extractBlockVars(css, ':root[data-theme="dark"],');

  const variants = [
    { id: 'default-light', tone: 'light', vars: rootVars },
    { id: 'default-dark', tone: 'dark', vars: { ...rootVars, ...darkVars } },
  ];
  for (const fam of TOP9_FAMILIES) {
    const lv = extractBlockVars(css, `:root[data-cgui-theme="${fam}-light"] {`);
    const dv = extractBlockVars(css, `:root[data-cgui-theme="${fam}-dark"] {`);
    variants.push({ id: `${fam}-light`, tone: 'light', vars: { ...rootVars, ...lv } });
    variants.push({ id: `${fam}-dark`, tone: 'dark', vars: { ...rootVars, ...darkVars, ...dv } });
  }
  assert.equal(variants.length, 20, '必须覆盖默认 + 前 9 套共 20 个明暗变体');

  const lightCanvasSet = new Set();
  const darkCanvasSet = new Set();
  for (const v of variants) {
    const canvas = v.vars['--color-canvas'].toUpperCase();
    const warm = v.vars['--color-canvas-warm'].toUpperCase();
    const elevated = (v.vars['--cgui-surface-elevated'] || canvas).toUpperCase();
    const ink = v.vars['--color-ink'].toUpperCase();
    const muted = v.vars['--color-ink-muted'].toUpperCase();
    const accent = v.vars['--color-accent'].toUpperCase();
    const onAccent = v.vars['--color-on-accent'].toUpperCase();
    const rateInk = (v.vars['--cgui-rate-ink'] || accent).toUpperCase();
    const codeBg = mixSrgb(ink, 4.5, canvas);

    if (v.tone === 'light') {
      assert.ok(!lightCanvasSet.has(canvas), `浅色画布色重复: ${v.id} (${canvas})`);
      lightCanvasSet.add(canvas);
    } else {
      assert.ok(!darkCanvasSet.has(canvas), `深色画布色重复: ${v.id} (${canvas})`);
      darkCanvasSet.add(canvas);
    }

    const rInkCanvas = contrastRatio(ink, canvas);
    const rInkWarm = contrastRatio(ink, warm);
    const rInkElev = contrastRatio(ink, elevated);
    const rInkCode = contrastRatio(ink, codeBg);
    const rMutedCanvas = contrastRatio(muted, canvas);
    const rMutedWarm = contrastRatio(muted, warm);
    const rBtn = contrastRatio(onAccent, accent);
    const rRate = contrastRatio(rateInk, canvas);

    assert.ok(rInkCanvas >= 7.0, `${v.id} 正文 vs 画布 ${rInkCanvas.toFixed(2)} < 7.0`);
    assert.ok(rInkWarm >= 7.0, `${v.id} 正文 vs 侧栏 ${rInkWarm.toFixed(2)} < 7.0`);
    assert.ok(rInkElev >= 7.0, `${v.id} 正文 vs 抬升面 ${rInkElev.toFixed(2)} < 7.0`);
    assert.ok(rInkCode >= 7.0, `${v.id} 代码正文 vs 代码块背景 ${rInkCode.toFixed(2)} < 7.0`);
    assert.ok(rMutedCanvas >= 4.5, `${v.id} 次字 vs 画布 ${rMutedCanvas.toFixed(2)} < 4.5`);
    assert.ok(rMutedWarm >= 4.5, `${v.id} 次字 vs 侧栏 ${rMutedWarm.toFixed(2)} < 4.5`);
    assert.ok(rBtn >= 4.5, `${v.id} 主按钮字 vs 按钮底 ${rBtn.toFixed(2)} < 4.5`);
    assert.ok(rRate >= 4.5, `${v.id} 速率字 vs 画布 ${rRate.toFixed(2)} < 4.5`);
  }
  assert.equal(lightCanvasSet.size, 10, '10 套浅色画布色两两唯一');
  assert.equal(darkCanvasSet.size, 10, '10 套深色画布色两两唯一');
});

check('M6-2 全部 26 套家族精确排序、5 套深色经典亮强调色与 52 变体更新三态对比度 >= 4.5:1', () => {
  const EXPECTED_ORDER = [
    ['default', '默认'],
    ['opencode', '炭橘'],
    ['claude', '暖陶'],
    ['wechat', '青碧'],
    ['skyline', '晴空'],
    ['tokyonight', 'Tokyo Night'],
    ['nord', 'Nord'],
    ['rosepine', 'Rosé Pine'],
    ['catppuccin', 'Catppuccin'],
    ['dracula', 'Dracula'],
    ['gruvbox', 'Gruvbox'],
    ['kanagawa', 'Kanagawa'],
    ['everforest', 'Everforest'],
    ['solarized', 'Solarized'],
    ['github', '素笺'],
    ['flexoki', 'Flexoki'],
    ['porcelain-teal', '青瓷静石'],
    ['indigo-studio', '靛青工坊'],
    ['moss-pine', '松烟苔绿'],
    ['vermilion-ink', '绯砂赤墨'],
    ['amber-slate', '琥珀黑金'],
    ['mist-plum', '雾梅烟紫'],
    ['glacier-cobalt', '冰川钴蓝'],
    ['titanium-mono', '钛灰无彩'],
    ['espresso-copper', '焙铜暖啡'],
    ['glass', '玻璃拟态(经典)'],
  ];
  assert.deepEqual(THEME_FAMILIES.map((f) => [f.id, f.name]), EXPECTED_ORDER, '26 套家族顺序与名称必须与 B18 逐项一致');

  const css = read('client/src/index.css');
  const themeVars = extractBlockVars(css, '@theme {');
  const rootExtraVars = extractBlockVars(css, ':root {\n  color-scheme: light;');
  const lightRoot = { ...themeVars, ...rootExtraVars };
  const darkVars = extractBlockVars(css, ':root[data-theme="dark"],');
  const darkRoot = { ...lightRoot, ...darkVars };

  // 5 套恢复的深色经典亮强调色主题主按钮对比度
  for (const id of ['tokyonight', 'dracula', 'gruvbox-dark', 'kanagawa', 'github-dark']) {
    const dv = extractBlockVars(css, `:root[data-cgui-theme="${id}"] {`);
    assert.ok(dv['--color-on-accent'], `${id} 必须显式声明 --color-on-accent`);
    const r = contrastRatio(dv['--color-on-accent'], dv['--color-accent']);
    assert.ok(r >= 4.5, `${id} 主按钮对比度 ${r.toFixed(2)} < 4.5`);
  }

  // 全量 52 变体「有更新」「下载/更新中（var(--color-ink) 前景）」「待重启」三态对比度 >= 4.5:1
  const resolveHex = (val, env) => {
    let cur = val;
    for (let i = 0; i < 4 && cur && cur.startsWith('var('); i++) {
      const m = cur.match(/^var\((--[a-z0-9-]+)\)$/);
      if (!m) break;
      cur = env[m[1]];
    }
    return cur;
  };
  let checkedVariants = 0;
  for (const fam of THEME_FAMILIES) {
    for (const tone of ['light', 'dark']) {
      const varId = fam[tone].id;
      const base = tone === 'dark' ? darkRoot : lightRoot;
      let env = { ...base };
      if (varId && !varId.startsWith('glass-classic')) {
        const tv = extractBlockVars(css, `:root[data-cgui-theme="${varId}"] {`);
        env = { ...base, ...tv };
        if (!tv['--cgui-brand']) env['--cgui-brand'] = env['--color-accent'];
      }
      const updateBg = resolveHex(env['--cgui-update-btn-bg'], env);
      const updateFg = resolveHex(env['--cgui-update-btn-fg'], env);
      const restartBg = resolveHex(env['--cgui-restart-btn-bg'], env);
      const restartFg = resolveHex(env['--cgui-restart-btn-fg'], env);
      const brandHex = resolveHex(env['--cgui-brand'], env);
      const warmHex = resolveHex(env['--color-canvas-warm'], env);
      const dlFgHex = resolveHex(env['--cgui-downloading-btn-fg'], env);
      const dlBg = mixSrgb(brandHex, 14, warmHex);

      const rUp = contrastRatio(updateFg, updateBg);
      const rRe = contrastRatio(restartFg, restartBg);
      const rDl = contrastRatio(dlFgHex, dlBg);
      assert.ok(rUp >= 4.5, `${fam.id}/${tone} 有更新按钮对比度 ${rUp.toFixed(2)} < 4.5`);
      assert.ok(rRe >= 4.5, `${fam.id}/${tone} 待重启按钮对比度 ${rRe.toFixed(2)} < 4.5`);
      assert.ok(rDl >= 4.5, `${fam.id}/${tone} 下载中按钮对比度 ${rDl.toFixed(2)} < 4.5`);
      checkedVariants += 1;
    }
  }
  assert.equal(checkedVariants, 52, '必须覆盖全部 26 家族 × 2 态 = 52 变体');
});

// ── 3. 模块 2：左栏 12 项(7画布+5设置)直列导航元数据、无状态过滤与老用户迁移 ──
check('M2-1 默认常驻项与工具简洁 navLabel 合规（含 extensions/automations）', () => {
  assert.deepEqual(
    [...DEFAULT_PINNED_PANELS],
    BUILTIN_BROWSER_UI_ENABLED ? ['files', 'automations', 'browser'] : ['files', 'automations'],
  );
  assert.equal(TOOL_PANEL_IDS.length, BUILTIN_BROWSER_UI_ENABLED ? 12 : 11);
  for (const id of TOOL_PANEL_IDS) {
    const meta = PANEL_META[id];
    assert.ok(meta && typeof meta.navLabel === 'string' && meta.navLabel.trim().length >= 2, `${id} 缺少合法 navLabel`);
  }
  assert.equal(PANEL_META.automations.navLabel, '自动化');
  assert.equal(PANEL_META.extensions.navLabel, '扩展');
  assert.equal(PANEL_META.artifacts.navLabel, '产物');
  assert.equal(PANEL_META.artifacts.shortLabel, '产物');
  assert.equal(PANEL_META.image.navLabel, '生图');
});

check('M2-2 老用户偏好去重迁移、非法/重复/旧项自动清洗与 0..12 支持', () => {
  const legacyExt = makeStorage({ [STORAGE_KEY_PINNED_PANELS]: JSON.stringify(['mcp', 'skills', 'market']) });
  assert.deepEqual(readPinnedPanels(legacyExt), ['extensions'], '旧 mcp/skills/market 应归一去重为 extensions');

  const mixed = makeStorage({ [STORAGE_KEY_PINNED_PANELS]: JSON.stringify(['term', 'changes', 'usage']) });
  assert.deepEqual(readPinnedPanels(mixed), ['term', 'changes', 'usage'], '有效 12 项应全部保留');

  const allInvalid = makeStorage({ [STORAGE_KEY_PINNED_PANELS]: JSON.stringify(['monitor', 'settings', 'unknown-id']) });
  assert.deepEqual(readPinnedPanels(allInvalid), [...DEFAULT_PINNED_PANELS], '全无效项应回落默认常驻项');

  const dirty = makeStorage({
    [STORAGE_KEY_PINNED_PANELS]: JSON.stringify(['files', 'settings', 'files', 'unknown-id', 'artifacts']),
  });
  assert.deepEqual(readPinnedPanels(dirty), ['files', 'artifacts'], '应去重并剔除 settings 与未知 id');

  const empty = makeStorage({ [STORAGE_KEY_PINNED_PANELS]: '[]' });
  assert.deepEqual(readPinnedPanels(empty), [], '用户显式清空固定项应合法返回空数组');

  const corrupt = makeStorage({ [STORAGE_KEY_PINNED_PANELS]: '{bad json' });
  assert.deepEqual(readPinnedPanels(corrupt), [...DEFAULT_PINNED_PANELS], '损坏 JSON 回落默认 3 项');

  const stWrite = makeStorage({});
  const saved = writePinnedPanels(['term', 'settings', 'term', 'mcp', 'image'], stWrite);
  assert.deepEqual(saved, ['term', 'extensions', 'image']);
  assert.deepEqual(readPinnedPanels(stWrite), ['term', 'extensions', 'image']);
});

// ── 4. 模块 5：紧凑用量格式化与无尾点 ────────────────────────────────────
check('M5-1 formatCompactCount 边界精度与 shortUsageModel 剥离 [1m]', () => {
  assert.equal(formatCompactCount(0), '0');
  assert.equal(formatCompactCount(-5), '0');
  assert.equal(formatCompactCount(NaN), '0');
  assert.equal(formatCompactCount(286), '286');
  assert.equal(formatCompactCount(999), '999');
  assert.equal(formatCompactCount(1000), '1k');
  assert.equal(formatCompactCount(1240), '1.2k');
  assert.equal(formatCompactCount(12000), '12k');
  assert.equal(formatCompactCount(999_949), '999.9k');
  assert.equal(formatCompactCount(999_950), '1M', '999,950 四舍五入进位应归入 1M 而非 1000k');
  assert.equal(formatCompactCount(1_200_000), '1.2M');
  assert.equal(formatCompactCount(2_000_000), '2M');
  assert.equal(shortUsageModel('claude-opus-4-7[1m]'), 'claude-opus-4-7');
  assert.equal(shortUsageModel(''), '');
});

// ── 5. 模块 9：会话监控双独立分组状态机 ──────────────────────────────────
check('M9-1 智能默认、手折记忆、1s 刷新不重置、0->1 自展与双组隔离', () => {
  // 初始：0 子代理、2 后台任务 → 子代理折、后台展开
  let s = createSessionMonitorState(0, 2);
  assert.deepEqual(s.subagents, { open: false, userToggled: false });
  assert.deepEqual(s.bgtasks, { open: true, userToggled: false });

  // 1s 刷新保持不变（返回同引用不引起无效重渲）
  assert.equal(reconcileSessionMonitorState(s, 0, 2), s);

  // 子代理 0 -> 1 且用户未手折 → 自动展开，不影响后台任务
  s = reconcileSessionMonitorState(s, 1, 2);
  assert.equal(s.subagents.open, true);
  assert.equal(s.subagents.userToggled, false);
  assert.equal(s.bgtasks.open, true);

  // 用户手动折叠子代理 → 记录 userToggled=true，后续 1s 刷新与新增至 3 个均不自动撑开
  s = { ...s, subagents: toggleGroupState(s.subagents) };
  assert.deepEqual(s.subagents, { open: false, userToggled: true });
  const afterPoll = reconcileSessionMonitorState(s, 3, 2);
  assert.equal(afterPoll.subagents.open, false, '用户手折后定时刷新与新增任务不得重开');
  assert.equal(afterPoll.bgtasks.open, true, '另一分组保持独立');

  // 切换到新会话重新初始化：不串用旧会话的手折记忆
  const sNew = createSessionMonitorState(1, 0);
  assert.deepEqual(sNew.subagents, { open: true, userToggled: false });
  assert.deepEqual(sNew.bgtasks, { open: false, userToggled: false });
});

// ── 6. 模块 10：模型与思考强度能力回落及一致性 ────────────────────────────
check('M10-1 effortCapsFor / effortAllowed / resolveEffortOnModelChange 与 EFFORT_LEVELS 跨文件一致', () => {
  const chatSrc = read('client/src/components/ChatInput.jsx');
  const m = chatSrc.match(/export const EFFORT_LEVELS = \[([\s\S]*?)\];/);
  assert.ok(m, 'ChatInput.jsx 必须保留 EFFORT_LEVELS 导出');
  const chatIds = [...m[1].matchAll(/id:\s*'([^']*)'/g)].map((x) => x[1]);
  assert.deepEqual(EFFORT_LEVELS.map((x) => x.id), chatIds, 'effortCaps.js 与 ChatInput.jsx 的 EFFORT_LEVELS 必须逐项一致');
  assert.deepEqual(EFFORT_LEVELS.map((x) => x.id).filter(Boolean), EFFORT_ORDER);

  const meta = {
    'no-think': { reasoning: false },
    'low-mid': { reasoning: true, efforts: ['low', 'medium'] },
  };
  // 不支持思考模型：locked 强制清空
  const noThinkCaps = effortCapsFor(meta, 'no-think[1m]');
  assert.equal(noThinkCaps.reasoning, false);
  assert.equal(effortAllowed(noThinkCaps, 'high'), false);
  assert.deepEqual(resolveEffortOnModelChange(noThinkCaps, 'high', 'low'), { effort: '', changed: true, reason: 'locked' });
  assert.deepEqual(resolveEffortOnModelChange(noThinkCaps, '', null), { effort: '', changed: false, reason: 'locked' });

  // 有限档位模型：非法当前档回落最高可用档 medium；合法记忆优先
  const lowMidCaps = effortCapsFor(meta, 'low-mid');
  assert.deepEqual(resolveEffortOnModelChange(lowMidCaps, 'xhigh', null), { effort: 'medium', changed: true, reason: 'fallback' });
  assert.deepEqual(resolveEffortOnModelChange(lowMidCaps, 'xhigh', 'low'), { effort: 'low', changed: true, reason: 'remembered' });
  assert.deepEqual(resolveEffortOnModelChange(lowMidCaps, 'medium', 'xhigh'), { effort: 'medium', changed: false, reason: 'kept' });

  assert.equal(effortMemoryKey('openai', 'gpt-5.2[1m]'), 'cgui-effort-openai-gpt-5.2');
});

check('M10-2 损坏 localStorage (effortBySession / customModels) 强校验自愈与原型污染防护', () => {
  // 1) 损坏非对象原始值与数组：readEffortBySession 自愈写回 '{}' 且返回无原型安全字典
  for (const broken of ['123', '"bad"', 'true', 'null', '[1,2,3]', '{bad-json']) {
    const st = makeStorage({ 'cgui-effort-by-session': broken });
    const clean = readEffortBySession(st);
    assert.equal(Object.getPrototypeOf(clean), null, `${broken} 应返回无原型安全对象`);
    assert.deepEqual(Object.keys(clean), [], `${broken} 清洗后应为空字典`);
    assert.equal(st.getItem('cgui-effort-by-session'), '{}', `${broken} 应自愈写回 '{}'`);
  }

  // 2) 原型污染 payload：JSON.parse 的 "__proto__" 自有属性被彻底过滤，合法会话保留，非法档位丢弃
  const protoPayload = '{"__proto__":{"polluted":"high"},"constructor":"high","prototype":"low","sid-ok":"high","sid-empty":"","sid-bad":"ultra"}';
  const stProto = makeStorage({ 'cgui-effort-by-session': protoPayload });
  const cleanProto = readEffortBySession(stProto);
  assert.equal(Object.getPrototypeOf(cleanProto), null);
  assert.equal(({}).polluted, undefined, '全局 Object.prototype 不得被污染');
  assert.equal(cleanProto['sid-ok'], 'high');
  assert.equal(cleanProto['sid-empty'], '');
  assert.equal(Object.prototype.hasOwnProperty.call(cleanProto, 'sid-bad'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(cleanProto, '__proto__'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(cleanProto, 'constructor'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(cleanProto, 'prototype'), false);

  // 3) readOwnEffort 对损坏原始值、原型键与合法键安全读取，不抛 TypeError
  assert.equal(readOwnEffort(123, 'sid-ok', 'medium'), 'medium');
  assert.equal(readOwnEffort('bad', 'sid-ok', 'medium'), 'medium');
  assert.equal(readOwnEffort(null, 'sid-ok', 'low'), 'low');
  assert.equal(readOwnEffort({}, 'toString', 'low'), 'low');
  assert.equal(readOwnEffort({}, 'constructor', 'low'), 'low');
  assert.equal(readOwnEffort(cleanProto, 'sid-ok', 'low'), 'high');
  assert.equal(readOwnEffort(cleanProto, 'sid-empty', 'high'), '');
  assert.equal(Object.getPrototypeOf(sanitizeEffortBySession({ a: 'low' })), null);

  // 4) effortCapsFor 对原型属性名（constructor / toString）安全回落默认能力，不把原型函数当条目
  const emptyMeta = {};
  assert.deepEqual(effortCapsFor(emptyMeta, 'constructor'), { reasoning: true, efforts: null });
  assert.deepEqual(effortCapsFor(emptyMeta, 'toString'), { reasoning: true, efforts: null });
  assert.deepEqual(effortCapsFor(emptyMeta, '__proto__'), { reasoning: true, efforts: null });

  // 5) customModels 损坏值清洗与自愈：过滤非字符串、空串与重复项
  assert.deepEqual(sanitizeCustomModels([123, null, '', '  ', 'my-model', 'my-model', { id: 'x' }, ' m2 ']), ['my-model', 'm2']);
  assert.deepEqual(sanitizeCustomModels('not-array'), []);
  const stCm = makeStorage({ 'cgui-custom-models': '[123, null, "", "valid-id", "valid-id"]' });
  assert.deepEqual(readCustomModels(stCm), ['valid-id']);
  assert.equal(stCm.getItem('cgui-custom-models'), '["valid-id"]');
});

check('M10-3 远端同步原型污染/数组防御、modelMeta 原型拒绝、全局 effort 强校验与跨平台路径归一', () => {
  // 1) 远端同步载荷含 __proto__ 污染键与非法档位：不清空合法本地会话、不污染 Object.prototype
  const localEffort = sanitizeEffortBySession({ 'sid-local': 'high', 'draft-1': 'low' });
  const maliciousServer = JSON.parse('{"__proto__":{"polluted":"high"},"constructor":"max","sid-remote":"max","sid-bad":"ultra"}');
  const cleanServer = sanitizeEffortBySession(maliciousServer);
  const mergedEffort = sanitizeEffortBySession(mergeSyncedMap(localEffort, cleanServer));
  assert.equal(Object.getPrototypeOf(mergedEffort), null);
  assert.equal(({}).polluted, undefined, 'mergeSyncedMap 与 sanitizeEffortBySession 不得污染全局 Object.prototype');
  assert.equal(mergedEffort['sid-local'], 'high', '合法本地会话必须保留');
  assert.equal(mergedEffort['draft-1'], 'low', '草稿会话必须保留');
  assert.equal(mergedEffort['sid-remote'], 'max', '合法远端会话应合入');
  assert.equal(Object.prototype.hasOwnProperty.call(mergedEffort, 'sid-bad'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(mergedEffort, '__proto__'), false);

  // 远端载荷为数组时被彻底忽略，不覆盖也不清空合法本地会话
  const mergedArr = sanitizeEffortBySession(mergeSyncedMap(localEffort, ['high', 'low']));
  assert.equal(mergedArr['sid-local'], 'high');
  assert.equal(Object.prototype.hasOwnProperty.call(mergedArr, '0'), false);
  // mergeSyncedMap 自身对原始恶意对象直接调用也必须跳过危险键并拒绝数组
  const rawMerged = mergeSyncedMap({ 'sid-a': 'v1' }, maliciousServer);
  assert.equal(Object.getPrototypeOf(rawMerged), null);
  assert.equal(rawMerged['sid-a'], 'v1');
  assert.equal(rawMerged['sid-remote'], 'max');
  assert.equal(Object.prototype.hasOwnProperty.call(rawMerged, '__proto__'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(rawMerged, 'constructor'), false);
  assert.equal(({}).polluted, undefined);
  assert.deepEqual(pushLocalOnlyKeys({ 'sid-1': 'high', toString: 'low', '__proto__': 'high' }, {}), ['sid-1', 'toString']);
  assert.deepEqual(pushLocalOnlyKeys(['a', 'b'], {}), []);

  // 2) effortCapsFor / effortSourceNote 拒绝 __proto__ 自有属性污染及数组 modelMeta
  const protoMeta = JSON.parse('{"__proto__":{"reasoning":false,"source":"table-variant","viaId":"evil"}}');
  assert.deepEqual(effortCapsFor(protoMeta, '__proto__'), { reasoning: true, efforts: null });
  assert.equal(effortSourceNote(protoMeta, '__proto__'), '');
  assert.deepEqual(effortCapsFor([{ reasoning: false }], '0'), { reasoning: true, efforts: null });
  assert.equal(effortSourceNote([{ source: 'table-variant', viaId: 'x' }], '0'), '');

  // 3) 非法全局 cgui-effort 回退 '' 并自愈存储；readOwnEffort 回退值同步校验
  assert.equal(sanitizeGlobalEffort('ultra'), '');
  assert.equal(sanitizeGlobalEffort(123), '');
  assert.equal(sanitizeGlobalEffort('xhigh'), 'xhigh');
  const stEff = makeStorage({ 'cgui-effort': 'ultra-invalid' });
  assert.equal(readGlobalEffort(stEff), '');
  assert.equal(stEff.getItem('cgui-effort'), '');
  assert.equal(readOwnEffort({}, 'missing-sid', 'ultra-invalid'), '');
  assert.equal(readOwnEffort({}, 'missing-sid', 'medium'), 'medium');

  // 4) Windows 盘符根与 POSIX 根去尾斜杠保护 + 跨平台大小写/斜杠路径比对
  assert.equal(stripWorkspaceTrailingSlash('C:\\'), 'C:\\');
  assert.equal(stripWorkspaceTrailingSlash('C:\\\\'), 'C:\\');
  assert.equal(stripWorkspaceTrailingSlash('C:/'), 'C:/');
  assert.equal(stripWorkspaceTrailingSlash('C:\\Users\\Demo\\'), 'C:\\Users\\Demo');
  assert.equal(stripWorkspaceTrailingSlash('/'), '/');
  assert.equal(stripWorkspaceTrailingSlash('///'), '/');
  assert.equal(stripWorkspaceTrailingSlash('/Users/Demo/'), '/Users/Demo');
  assert.equal(normalizeWorkspacePathForCompare('C:\\'), normalizeWorkspacePathForCompare('c:/'));
  assert.equal(
    normalizeWorkspacePathForCompare('C:\\Users\\Demo\\Repo\\'),
    normalizeWorkspacePathForCompare('c:/users/demo/repo'),
  );
  assert.equal(normalizeWorkspacePathForCompare('/'), '/');
  assert.equal(normalizeComparePath('C:\\'), 'c:/');
  assert.equal(normalizeComparePath('/'), '/');
  assert.equal(
    normalizeWorkspacePathForCompare('/Users/Demo/Repo/'),
    normalizeWorkspacePathForCompare('/users/demo/repo'),
  );

  // 5) r223 撤回保护：settingsEffortPin 继承全局 effort，显式 pin ''（默认）触发变化感知，全局 '' 时不变
  {
    const beforePinHigh = readOwnEffort({}, 'sid-r223', 'high');
    const afterPinDefault = readOwnEffort({ 'sid-r223': '' }, 'sid-r223', 'high');
    assert.equal(beforePinHigh, 'high', '未 pin 时应继承全局 high');
    assert.equal(afterPinDefault, '', '显式 pin 默认空串后应切为 ""');
    assert.notEqual(beforePinHigh, afterPinDefault, '全局 high → 显式默认 "" 必须触发变更感知');
    assert.equal(readOwnEffort({}, 'sid-r223', ''), '', '全局为 "" 且未 pin 时为 ""');
    assert.equal(readOwnEffort({ 'sid-r223': '' }, 'sid-r223', ''), '', '全局为 "" 且显式 pin "" 时保持不变');
  }

  // 6) effortAllowed / resolveEffortOnModelChange 拒绝脏档位与脏 per-model 记忆
  {
    const unrestricted = { reasoning: true, efforts: null };
    assert.equal(effortAllowed(unrestricted, 'high'), true);
    assert.equal(effortAllowed(unrestricted, ''), true);
    assert.equal(effortAllowed(unrestricted, 'ultra-dirty'), false, '无 efforts 声明时也必须拦截非法档位');
    assert.equal(effortAllowed(unrestricted, null), false);
    assert.deepEqual(
      resolveEffortOnModelChange(unrestricted, 'low', 'ultra-dirty'),
      { effort: 'low', changed: false, reason: 'kept' },
      '非法记忆值必须被过滤，不覆盖合法当前档',
    );
    assert.deepEqual(
      resolveEffortOnModelChange(unrestricted, 'ultra-dirty', null),
      { effort: 'max', changed: true, reason: 'fallback' },
      '非法当前档在无 efforts 声明时也应回落合法最高档',
    );
  }

  // 7) routing.js customModels 纵深清洗：损坏数组与非字符串元素不误伤合法模型也不抛错
  {
    const guardAllDirty = makeProviderModelGuard({
      availableModels: [],
      customModels: [123, null, '', { id: 'bad' }],
      officialAnthropic: false,
    });
    assert.equal(guardAllDirty('any-model'), true, '全为脏元素时按空列表放行，不误杀');
    const guardMixed = makeProviderModelGuard({
      availableModels: [{ id: 'm-a' }],
      customModels: [123, null, '  custom-m  '],
      officialAnthropic: false,
    });
    assert.equal(guardMixed('custom-m[1m]'), true);
    assert.equal(guardMixed('123'), false);
    assert.equal(
      resolveSendModel({
        pin: 'custom-m',
        hist: null,
        globalModel: 'm-a',
        availableModels: [{ id: 'm-a' }],
        customModels: [123, null, 'custom-m'],
        officialAnthropic: false,
      }),
      'custom-m',
    );
  }
});

console.log(`\ncheck-r325-ui-flagship: ${pass} passed, ${fails.length} failed`);
if (fails.length) process.exit(1);
