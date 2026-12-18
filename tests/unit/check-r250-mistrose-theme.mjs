#!/usr/bin/env node
// r250:新内置配色「雾玫」(mistrose) —— 浅色/深色各一套,低饱和暖粉灰。
// 断言:家族注册与 CSS 变体都在、色值与弹层预览卡自洽、关键对比度过线
// (正文 / 折叠行 / 强调色 / on-accent / genui 8 色分类色板)。运行:node tests/unit/check-r250-mistrose-theme.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { THEME_FAMILIES } from '../../client/src/stores/sessionStore.js';

const css = readFileSync(new URL('../../client/src/index.css', import.meta.url), 'utf8');

const rgb = (h) => [1, 3, 5].map((k) => parseInt(h.slice(k, k + 2), 16));
const lin = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const lum = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const mix = (a, b, t) => a.map((v, i) => Math.round(v * t + b[i] * (1 - t)));

function block(sel) {
  const head = `:root[data-cgui-theme="${sel}"] {`;
  const i = css.indexOf(head);
  assert.ok(i >= 0, `找不到主题块 ${sel}`);
  const body = css.slice(i, css.indexOf('}', i) + 1);
  return Object.fromEntries([...body.matchAll(/--([a-z0-9-]+):\s*([^;]+);/gi)].map((m) => [m[1], m[2].trim()]));
}

const REQUIRED = [
  'color-canvas', 'color-canvas-warm', 'color-canvas-deep', 'color-canvas-sunken',
  'color-ink', 'color-ink-soft', 'color-ink-muted', 'color-ink-faint', 'color-ink-ghost',
  'color-accent', 'color-accent-hover', 'color-accent-subtle', 'color-accent-muted', 'color-on-accent',
  'glass-base-bg', 'glass-thick-bg', 'glass-thin-bg', 'glass-bar-bg',
  'glass-specular', 'glass-shade', 'glass-edge', 'glass-edge-outer', 'glass-shadow',
  'scrollbar-thumb', 'scrollbar-thumb-hover',
];

// t1 家族注册:id / 名称 / 双变体 / 不重复
const fam = THEME_FAMILIES.find((f) => f.id === 'mistrose');
assert.ok(fam, 't1: THEME_FAMILIES 含 mistrose 家族');
assert.equal(fam.name, '雾玫', 't1: 展示名');
assert.equal(fam.light.id, 'mistrose-light', 't1: 浅色变体 id');
assert.equal(fam.dark.id, 'mistrose-dark', 't1: 深色变体 id');
assert.equal(THEME_FAMILIES.filter((f) => f.id === 'mistrose').length, 1, 't1: 不重复');

// t2 CSS 两块齐全,必需变量都有
const L = block('mistrose-light');
const D = block('mistrose-dark');
for (const [tag, b] of [['light', L], ['dark', D]]) {
  for (const k of REQUIRED) assert.ok(b[k], `t2: ${tag} 缺少变量 --${k}`);
}

// t3 预览卡四色与 CSS 对齐
assert.equal(fam.light.bg, L['color-canvas'], 't3: 浅色预览 bg = canvas');
assert.equal(fam.light.bg2, L['color-canvas-deep'], 't3: 浅色预览 bg2 = canvas-deep');
assert.equal(fam.light.fg, L['color-ink'], 't3: 浅色预览 fg = ink');
assert.equal(fam.light.accent, L['color-accent'], 't3: 浅色预览 accent = accent');
assert.equal(fam.dark.bg, D['color-canvas'], 't3: 深色预览 bg = canvas');
assert.equal(fam.dark.bg2, D['color-canvas-deep'], 't3: 深色预览 bg2 = canvas-deep');
assert.equal(fam.dark.fg, D['color-ink'], 't3: 深色预览 fg = ink');
assert.equal(fam.dark.accent, D['color-accent'], 't3: 深色预览 accent = accent');

// t4 对比度:正文 ≥ 4.5、强调色对画布 ≥ 3(终端块状光标)、强调底上的字 ≥ 4.5、
//    折叠行(ink-muted 70% + ink-soft)比正文淡且 ≥ 4.5
for (const [tag, b] of [['light', L], ['dark', D]]) {
  const canvas = rgb(b['color-canvas']);
  const body = contrast(rgb(b['color-ink-soft']), canvas);
  const accentOnCanvas = contrast(rgb(b['color-accent']), canvas);
  const onAccent = contrast(rgb(b['color-on-accent']), rgb(b['color-accent']));
  const fold = contrast(mix(rgb(b['color-ink-muted']), rgb(b['color-ink-soft']), 0.70), canvas);
  assert.ok(body >= 4.5, `t4: ${tag} 正文对比 ${body.toFixed(2)} < 4.5`);
  assert.ok(accentOnCanvas >= 3, `t4: ${tag} accent 对画布 ${accentOnCanvas.toFixed(2)} < 3`);
  assert.ok(onAccent >= 4.5, `t4: ${tag} on-accent 对 accent ${onAccent.toFixed(2)} < 4.5`);
  assert.ok(fold >= 4.5 && fold <= body + 0.01, `t4: ${tag} 折叠行 ${fold.toFixed(2)} 应在 4.5 与正文 ${body.toFixed(2)} 之间`);
}

// t5 深色确实深、浅色确实浅(画布明暗分档不能反)
assert.ok(contrast(rgb(L['color-canvas']), [255, 255, 255]) < contrast(rgb(L['color-canvas']), [0, 0, 0]), 't5: 浅色画布应偏亮');
assert.ok(contrast(rgb(D['color-canvas']), [255, 255, 255]) > contrast(rgb(D['color-canvas']), [0, 0, 0]), 't5: 深色画布应偏暗');

// t6 genui 8 色分类色板在 canvas / canvas-warm 上都 ≥ 3:1(与 check-genui-palette 同口径)
const PAL = {
  light: ['#326BDE', '#1E814F', '#97680A', '#D43425', '#127B91', '#CD307E', '#66718B', '#994CD0'],
  dark: ['#6791E6', '#27A667', '#C4870C', '#E46F65', '#17A1BC', '#DD6DA5', '#8993A8', '#B47BDC'],
};
for (const [tag, b] of [['light', L], ['dark', D]]) {
  for (const surface of [b['color-canvas'], b['color-canvas-warm']]) {
    for (const hex of PAL[tag]) {
      const c = contrast(rgb(hex), rgb(surface));
      assert.ok(c >= 3, `t6: ${tag} 分类色 ${hex} 对 ${surface} 只有 ${c.toFixed(2)}:1`);
    }
  }
}

console.log('check-r250-mistrose-theme: all passed');
