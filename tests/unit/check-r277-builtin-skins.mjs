#!/usr/bin/env node
// r277【单测】：5 套原创带特效内置 T2 皮肤（grand-line / nerv-eva / black-myth / ghibli-sky / manga-pop）全检：
//   ① 四件套（skin.json / skin.css / a11y.css / client.js）存在且非空，零 emoji；
//   ② manifest 过 validateManifest，tier=2、三件套字段收录、0 var_rejected，浅/深色基础对比度达标；
//   ③ client.js 过 validateT2Script 黑名单，零 innerHTML、无 MutationObserver、具备 data-cgui-skin 归属守卫、幂等前置 dispose 与 reduced-motion 早退；
//   ④ skin.css 锚点全部在 SKIN_ANCHOR_IDS 清单内、作用域闭合、无顶栏硬编码 padding-left、无负 bottom 被 overflow-hidden 裁切；
//   ⑤ 深色顶栏/侧栏局部覆写 --color-ink-*，亮橙深色皮肤覆写 --color-on-accent，浮层 .glass-popover 在 a11y.css 保持不透底。
// Run: node tests/unit/check-r277-builtin-skins.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const { validateManifest, validateT2Script } = await import(join(root, 'server', 'utils', 'skin-validate.js'));
const { SKIN_ANCHOR_IDS } = await import(join(root, 'client', 'src', 'utils', 'skinAnchors.js'));

const SKINS = ['grand-line', 'nerv-eva', 'black-myth', 'ghibli-sky', 'manga-pop'];
const DARK_TOPBAR_SKINS = new Set(['grand-line', 'nerv-eva', 'black-myth', 'manga-pop']);
const DARK_SIDEBAR_SKINS = new Set(['grand-line', 'nerv-eva']);
const DARK_BRIGHT_ACCENT_SKINS = new Set(['nerv-eva', 'ghibli-sky']);
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

function hexContrast(a, b) {
  const toRgb = (h) => {
    const x = h.replace('#', '');
    return [0, 2, 4].map((i) => parseInt(x.slice(i, i + 2), 16) / 255);
  };
  const lum = (rgb) => {
    const c = rgb.map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  };
  const l1 = lum(toRgb(a));
  const l2 = lum(toRgb(b));
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

for (const slug of SKINS) {
  const dir = join(root, 'client', 'src', 'builtin-skins', slug);
  const texts = {};
  for (const f of ['skin.json', 'skin.css', 'a11y.css', 'client.js']) {
    const t = readFileSync(join(dir, f), 'utf8');
    assert.ok(t.trim().length > 0, `${slug}/${f} 为空`);
    assert.equal(EMOJI_RE.test(t), false, `${slug}/${f} 不得包含 emoji`);
    texts[f] = t;
  }

  const manifest = JSON.parse(texts['skin.json']);
  const mv = validateManifest(manifest, new Set(Object.keys(texts)));
  assert.ok(mv.ok, `${slug} manifest 被拒: ${JSON.stringify(mv)}`);
  assert.equal(mv.manifest.tier, 2, `${slug} tier 必须是 2`);
  for (const k of ['skin_css', 'a11y_css', 'client_js']) {
    assert.ok(mv.manifest[k], `${slug} manifest 未收录 ${k}`);
  }
  const varRejected = mv.warnings.filter((w) => w.code === 'var_rejected');
  assert.deepEqual(varRejected, [], `${slug} 有 token 被拒: ${JSON.stringify(varRejected)}`);

  // 基础可读性守卫：canvas 与 canvas-deep 对 ink 对比度 ≥ 7:1（防止黑底黑字）
  for (const mode of ['light', 'dark']) {
    const vars = manifest[mode]?.vars || {};
    const cCanvas = hexContrast(vars['--color-ink'], vars['--color-canvas']);
    const cDeep = hexContrast(vars['--color-ink'], vars['--color-canvas-deep']);
    assert.ok(cCanvas >= 7, `${slug}.${mode} ink/canvas 对比度不足: ${cCanvas.toFixed(2)}`);
    assert.ok(cDeep >= 7, `${slug}.${mode} ink/canvas-deep 对比度不足: ${cDeep.toFixed(2)}`);
  }

  const js = texts['client.js'];
  const t2 = validateT2Script(js);
  assert.ok(t2.ok, `${slug} client.js 命中黑名单: ${JSON.stringify(t2.hits)}`);
  assert.ok(js.includes('window.__cguiSkinDispose'), `${slug} 未注册 __cguiSkinDispose`);
  assert.ok(js.includes(`'builtin-${slug}'`), `${slug} 缺 data-cgui-skin 归属守卫`);
  assert.ok(js.includes("typeof window.__cguiSkinDispose === 'function'"), `${slug} 缺幂等前置 dispose 清理`);
  assert.ok(js.includes('prefers-reduced-motion: reduce'), `${slug} 缺 reduced-motion 早退`);
  assert.equal(/\binnerHTML\b/.test(js), false, `${slug} client.js 禁止使用 innerHTML`);
  assert.equal(/\bMutationObserver\b/.test(js), false, `${slug} client.js 禁止挂全局 MutationObserver`);

  const css = texts['skin.css'];
  const scope = `data-cgui-${slug}`;
  assert.ok(css.includes(scope), `${slug} skin.css 缺作用域标记 ${scope}`);
  assert.ok(js.includes(scope), `${slug} client.js 未挂作用域标记 ${scope}`);
  assert.ok(texts['a11y.css'].includes('.glass-popover'), `${slug} a11y.css 须显式保护 .glass-popover 不透底`);
  assert.equal(/padding-left:\s*\d+px/.test(css), false, `${slug} skin.css 不得硬编码顶栏/容器 padding-left`);
  assert.equal(/\[data-cgui="topbar"\]::after\s*\{[^}]*bottom:\s*-/.test(css), false, `${slug} topbar::after 禁止负 bottom（会被 overflow-hidden 裁切）`);
  assert.equal(/\[data-cgui="panel-dock"\]\s+button(?!\[aria-pressed)/.test(css), false, `${slug} panel-dock 按钮规则必须限定 button[aria-pressed]，禁止误伤「更多」轻按钮`);

  if (DARK_TOPBAR_SKINS.has(slug)) {
    assert.match(css, /\[data-cgui="topbar"\][^{]*\{[^}]*--color-ink-muted:/s, `${slug} 深色顶栏须局部覆写 --color-ink-muted`);
  }
  if (DARK_SIDEBAR_SKINS.has(slug)) {
    assert.match(css, /\[data-cgui="sidebar"\]\s*\{[^}]*--color-ink-soft:/s, `${slug} 深色侧栏须局部覆写 --color-ink-soft`);
  }
  if (DARK_BRIGHT_ACCENT_SKINS.has(slug)) {
    assert.match(css, /--color-on-accent:\s*#[0-9a-f]{6}/i, `${slug} 深色亮强调色须覆写深色 --color-on-accent`);
  }

  const anchorIds = [...css.matchAll(/\[data-cgui="([^"]+)"\]/g)].map((m) => m[1]);
  assert.ok(anchorIds.length > 0, `${slug} skin.css 未使用任何 data-cgui 锚点`);
  for (const id of anchorIds) {
    assert.ok(SKIN_ANCHOR_IDS.includes(id), `${slug} 锚点 ${id} 不在 SKIN_ANCHORS 清单内`);
  }
}

console.log(`✅ check-r277-builtin-skins: ${SKINS.length}/5 套原创 T2 特效皮肤全部通过`);
