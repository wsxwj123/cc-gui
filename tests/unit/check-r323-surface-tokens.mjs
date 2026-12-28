#!/usr/bin/env node
// r323: 表面令牌、字体预加载、抗锯齿条件化、光斑权重、特异性顺序与语义色（单层/悬停）对比度静态守卫。
// 运行：node tests/unit/check-r323-surface-tokens.mjs
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';

// 引号感知 CSS 注释扫描与剥离（同时检测未闭合 /*、嵌套 /*、孤立 */，不误伤字符串内 /* */）
function stripCssComments(src, rel = 'css') {
  let out = '';
  let inComment = false;
  let quote = null;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (inComment) {
      if (ch === '/' && next === '*') {
        return { error: `${rel}: 存在嵌套注释起始 /*（位置 ${i}）`, clean: '' };
      }
      if (ch === '*' && next === '/') {
        inComment = false;
        i++;
        continue;
      }
      if (ch === '\n') out += '\n';
      continue;
    }
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < src.length) {
        out += src[++i];
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '*') {
      inComment = true;
      i++;
      continue;
    }
    if (ch === '*' && next === '/') {
      return { error: `${rel}: 存在孤立注释结束 */（位置 ${i}）`, clean: '' };
    }
    out += ch;
  }
  if (inComment) return { error: `${rel}: 存在未闭合注释 /*`, clean: '' };
  return { error: null, clean: out };
}

function extractBlockByBrace(src, headerRegex) {
  const m = headerRegex.exec(src);
  if (!m) return null;
  const openIdx = src.indexOf('{', m.index);
  if (openIdx === -1) return null;
  let depth = 0;
  let quote = null;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return src.slice(openIdx + 1, i);
    }
  }
  return null;
}

function walk(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(jsx|tsx|css)$/.test(e.name)) out.push(p);
  }
  return out;
}

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const cssRaw = readFileSync(join(root, 'client/src/index.css'), 'utf8');
const cssStripped = stripCssComments(cssRaw, 'client/src/index.css');
assert.equal(cssStripped.error, null, cssStripped.error || '');
const css = cssStripped.clean;
const htmlRaw = readFileSync(join(root, 'client/index.html'), 'utf8');
const html = htmlRaw.replace(/<!--[\s\S]*?-->/g, '');

// ── 1. 源码扫描：注释健康、零 prefers-color-scheme: dark、零非变量 0.5px 边框、零 bg-black/{5,10}、零 bg-*-50/100、零边框色作底色 ──
{
  const files = walk(join(root, 'client/src')).filter((p) => {
    const rel = relative(root, p).replace(/\\/g, '/');
    return rel !== 'client/src/sandbox/sandboxBase.css';
  });
  assert.ok(files.length >= 24, `扫描文件数异常: ${files.length}`);

  const reMediaDark = /@media[^{]*prefers-color-scheme\s*:\s*dark/i;
  const reBorderHalf = /border(?:-(?:top|right|bottom|left|inline|block|start|end|width))*\s*:[^;{}]*(?<!\d)(?:0?\.50*px)\b/i;
  const reJsxBorderHalf = /border(?:-[tblrxyse])?-\[(?:length:)?(?:0?\.50*px)\]/i;
  const reBlackLow = /(?:^|[\s:"'`{])(?:[a-z0-9-]+:)*!?bg-black\/(?:(?:5|10)|\[(?:0?\.050*|0?\.10*|5%|10%)\])!?(?=$|[\s"'`}/])/;
  const reTint = /(?:^|[\s:"'`{])(?:[a-z0-9-]+:)*!?bg-(?:red|rose|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink)-(?:50|100|200)(?:\/\d+)?!?(?=$|[\s"'`}/])/;
  const reBorderAsBgJsx = /(?:(?:[a-z0-9-]+:)*!?)bg-(?:\[var\(--cg-[a-z]+-border(?:,[^\]]*)?\)\]|\(--cg-[a-z]+-border(?:,[^)]*)?\))/;
  const reBorderAsBgCss = /background(?:-color)?\s*:\s*var\(--cg-[a-z]+-border\b/i;

  const offenders = [];
  for (const p of files) {
    const rel = relative(root, p).replace(/\\/g, '/');
    const text = readFileSync(p, 'utf8');
    let clean = text;
    if (rel.endsWith('.css')) {
      const res = stripCssComments(text, rel);
      if (res.error) { offenders.push(res.error); continue; }
      clean = res.clean;
    }

    if (reMediaDark.test(clean)) offenders.push(`${rel} 残留 @media ... prefers-color-scheme: dark`);
    if (rel.endsWith('.css') && reBorderHalf.test(clean)) offenders.push(`${rel} 残留非变量 0.5px/.5px 边框`);
    if (rel.endsWith('.css') && reBorderAsBgCss.test(clean)) offenders.push(`${rel} CSS 中禁止将 --cg-*-border 用作背景色`);

    const lines = clean.split('\n');
    lines.forEach((line, i) => {
      const no = i + 1;
      if (/\.(jsx|tsx)$/.test(rel) && reBlackLow.test(line)) offenders.push(`${rel}:${no} 残留 bg-black/{5,10}`);
      if (/\.(jsx|tsx)$/.test(rel) && reTint.test(line)) offenders.push(`${rel}:${no} 残留 bg-*-50/100`);
      if (/\.(jsx|tsx)$/.test(rel) && reJsxBorderHalf.test(line)) offenders.push(`${rel}:${no} 残留 border-[0.5px]/[length:0.5px]`);
      if (reBorderAsBgJsx.test(line)) offenders.push(`${rel}:${no} 禁止将 --cg-*-border 用作背景或悬停底色`);
    });
  }
  assert.deepEqual(offenders, [], `源码令牌守卫失败:\n  ${offenders.join('\n  ')}`);
}

// ── 2. 50 主题 × 2 表面 × 5 语义色 WCAG 对比度（单层态 + 单层叠加 --cg-hover 悬停态）+ 光斑与边框宽约束 ──
{
  const rgb = (h) => [1, 3, 5].map((k) => parseInt(h.slice(k, k + 2), 16));
  const lin = (c) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const lum = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  const contrast = (a, b) => {
    const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
    return (x + 0.05) / (y + 0.05);
  };
  const mix = (a, b, t) => a.map((v, i) => v * t + b[i] * (1 - t));
  const isHex = (v) => /^#[0-9a-f]{6}$/i.test(v || '');

  const parseVars = (body) => Object.fromEntries(
    [...body.matchAll(/--([a-z0-9-]+):\s*([^;]+);/gi)].map((m) => [m[1], m[2].trim()]),
  );
  const hexVars = (vars) => Object.fromEntries(Object.entries(vars).filter(([, v]) => isHex(v)));

  const rules = [];
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    rules.push({ sel: m[1].trim(), vars: parseVars(m[2]), body: m[2], index: m.index });
  }

  const themeMatch = css.match(/@theme\s*\{([^{}]*)\}/);
  assert.ok(themeMatch, '找不到 @theme 块');
  const lightThemeVars = hexVars(parseVars(themeMatch[1]));

  const rootSem = rules.find((r) => r.sel === ':root' && r.vars['cg-warn-ink']);
  assert.ok(rootSem, '找不到定义 --cg-warn-ink 的 plain :root 块');
  assert.match(rootSem.body, /color-scheme\s*:\s*light\s*;/, ':root 缺少 color-scheme: light');
  assert.equal(rootSem.vars['cg-ambient-glow'], 'none', ':root 默认 --cg-ambient-glow 应为 none');
  assert.equal(rootSem.vars['glass-border-w'], '1px', ':root 默认 --glass-border-w 应为 1px');

  const darkRule = rules.find((r) => /^:root\[data-theme="dark"\]/.test(r.sel) && r.vars['cg-warn-ink']);
  assert.ok(darkRule, '找不到包含 --cg-warn-ink 的深色 mixin');
  assert.match(darkRule.body, /color-scheme\s*:\s*dark\s*;/, '深色 mixin 缺少 color-scheme: dark');
  assert.equal(darkRule.vars['cg-ambient-glow'], undefined, 'default-dark 应保持纯净无 --cg-ambient-glow');
  const darkBase = hexVars(darkRule.vars);

  // ── 级联顺序断言：非玻璃主题默认重置块不得以顶层 :where() 降权，且必须位于深色 mixin 之后、首个命名主题之前 ──
  const resetSel = ':root[data-cgui-theme]:where(:not([data-cgui-theme="glass-classic"]):not([data-cgui-theme="glass-classic-dark"]))';
  assert.doesNotMatch(css, /:where\(:root\[data-cgui-theme\]:not\(/, '禁止以顶层 :where(:root[data-cgui-theme]...) 将默认重置降权为 (0,0,0)');
  const darkIdx = css.indexOf(':root[data-theme="dark"]');
  const resetIdx = css.indexOf(resetSel);
  const firstNamedIdx = css.indexOf(':root[data-cgui-theme="claude-warm"]');
  assert.ok(darkIdx > 0 && resetIdx > darkIdx && firstNamedIdx > resetIdx,
    `非玻璃主题默认重置块必须位于 :root[data-theme="dark"](${darkIdx}) 之后、首个命名主题(${firstNamedIdx}) 之前，实际: ${resetIdx}`);
  const resetRule = rules.find((r) => r.sel === resetSel);
  assert.ok(resetRule, '找不到非玻璃主题默认重置块');
  assert.equal(resetRule.vars['cgui-surface-elevated'], 'var(--color-canvas)', '非玻璃主题默认重置块应设 --cgui-surface-elevated: var(--color-canvas)');
  const skinResetRule = rules.find((r) => r.sel === ':root[data-cgui-skin]' && r.vars['cgui-surface-elevated'] === 'var(--color-canvas)');
  assert.ok(skinResetRule, '缺少 :root[data-cgui-skin] 默认抬升底色随皮肤画布规则');
  const skinResetIdx = skinResetRule.index;
  assert.ok(skinResetIdx < css.indexOf('.glass-popover'), ':root[data-cgui-skin] 规则须位于 .glass-popover 之前');
  assert.match(css, /:where\(:root\[data-theme="dark"\],\s*:root\[data-theme="auto"\]\[data-theme-system="dark"\]\)\s*::selection\s*\{/, '深色 ::selection 须用 :where(...) 降权以避免压制 .cgui-dark-select::selection');

  // ── glass-classic / glass-classic-dark 必须保留 0.5px，其余非玻璃主题不得覆写 --glass-border-w: 0.5px ──
  const glassRule = rules.find((r) =>
    r.sel.includes(':root[data-cgui-theme="glass-classic"]') &&
    r.sel.includes(':root[data-cgui-theme="glass-classic-dark"]'),
  );
  assert.ok(glassRule, '找不到 glass-classic/glass-classic-dark 恢复块');
  assert.equal(glassRule.vars['glass-border-w'], '0.5px', 'glass-classic 家族应保留 --glass-border-w: 0.5px');
  for (const r of rules) {
    if (r === glassRule) continue;
    if (r.vars['glass-border-w']) {
      assert.notEqual(r.vars['glass-border-w'], '0.5px', `非玻璃规则 ${r.sel} 不得将 --glass-border-w 覆写为 0.5px`);
    }
  }

  const NEED = ['color-canvas', 'color-canvas-warm', 'color-ink'];
  const complete = (v) => NEED.every((k) => v[k]);

  const themes = new Map();
  const themeAllVars = new Map();
  const themeFirstIdx = new Map();
  themes.set('default-light', { ...lightThemeVars, ...hexVars(rootSem.vars) });
  themeAllVars.set('default-light', { ...parseVars(themeMatch[1]), ...rootSem.vars });
  themes.set('default-dark', { ...darkBase });
  themeAllVars.set('default-dark', { ...darkRule.vars });

  for (const r of rules) {
    const parts = r.sel.split(',').map((s) => s.trim());
    const names = parts.map((p) => p.match(/^:root\[data-cgui-theme="([a-z0-9-]+)"\]$/)?.[1]);
    if (!names.length || names.some((n) => !n)) continue;
    const hv = hexVars(r.vars);
    for (const n of names) {
      if (!themeFirstIdx.has(n)) themeFirstIdx.set(n, r.index);
      if (Object.keys(hv).length) themes.set(n, { ...(themes.get(n) || {}), ...hv });
      themeAllVars.set(n, { ...(themeAllVars.get(n) || {}), ...r.vars });
    }
  }
  for (const [n, v] of [...themes]) if (!complete(v)) themes.delete(n);
  assert.equal(themes.size, 50, `应解析到 50 个主题，实际: ${themes.size}`);
  for (const [name] of themes) {
    if (name === 'default-light' || name === 'default-dark') continue;
    assert.ok(themeFirstIdx.get(name) > resetIdx, `命名主题 ${name} 必须位于非玻璃默认重置块之后`);
    assert.ok(themeFirstIdx.get(name) < skinResetIdx, `命名主题 ${name} 必须位于 :root[data-cgui-skin] 重置块之前`);
  }

  // ── 光斑范围断言：仅 4 个主题声明非 none 的 --cg-ambient-glow，其余 46 个主题均不声明 ──
  const GLOW_ALLOWED = new Set(['claude-warm', 'claude-dark', 'skyline-light', 'skyline-dark']);
  for (const t of GLOW_ALLOWED) {
    const glowVal = themeAllVars.get(t)?.['cg-ambient-glow'];
    assert.ok(glowVal && glowVal.toLowerCase() !== 'none', `${t} 应声明非 none 的 --cg-ambient-glow`);
  }
  for (const [name] of themes) {
    if (GLOW_ALLOWED.has(name) || name === 'default-light') continue;
    assert.equal(themeAllVars.get(name)?.['cg-ambient-glow'], undefined, `${name} 应保持纯净无 --cg-ambient-glow`);
  }

  const LOW_CONTRAST = ['solarized-light', 'tokyonight-day', 'solarized-dark'];
  const TONES = ['warn', 'err', 'ok', 'info', 'violet'];

  const lowRule = rules.find((r) =>
    LOW_CONTRAST.every((t) => r.sel.includes(`:root[data-cgui-theme="${t}"]`)),
  );
  assert.ok(lowRule, '找不到 3 个原生低对比度主题的覆写块');
  for (const tone of TONES) {
    assert.equal(lowRule.vars[`cg-${tone}-ink`], 'var(--color-ink)', `${tone} 低对比覆写应为 var(--color-ink)`);
  }

  const resolveMix = (expr, env) => {
    const m = expr.match(/^color-mix\(in srgb,\s*var\(--([a-z0-9-]+)\)\s*([\d.]+)%,\s*(transparent|var\(--([a-z0-9-]+)\))\s*\)$/);
    assert.ok(m, `无法解析 color-mix 公式: ${expr}`);
    const fgHex = env[m[1]];
    assert.ok(isHex(fgHex), `缺少基色变量 --${m[1]} (${expr})`);
    const t = Number(m[2]) / 100;
    if (m[3] === 'transparent') return { rgb: rgb(fgHex), alpha: t };
    const bgHex = env[m[4]];
    assert.ok(isHex(bgHex), `缺少混底变量 --${m[4]} (${expr})`);
    return { rgb: mix(rgb(fgHex), rgb(bgHex), t), alpha: 1 };
  };

  const problems = [];
  for (const [name, raw] of themes) {
    const isDark = lum(rgb(raw['color-canvas'])) < 0.25;
    const baseVars = isDark ? darkBase : lightThemeVars;
    const baseSem = isDark ? darkRule.vars : rootSem.vars;
    const customVars = themeAllVars.get(name) || {};
    const semVars = { ...baseSem };
    for (const [k, v] of Object.entries(customVars)) {
      if (k.startsWith('cg-')) semVars[k] = v;
    }
    const env = { ...baseVars, ...raw };
    for (const fixedKey of ['cg-info-base', 'cg-violet-base']) {
      if (!isHex(env[fixedKey])) env[fixedKey] = semVars[fixedKey];
    }
    const hoverSpec = resolveMix(semVars['cg-hover'], env);
    const inkRgb = rgb(env['color-ink']);

    for (const surfaceKey of ['color-canvas', 'color-canvas-warm']) {
      const surf = rgb(env[surfaceKey]);
      for (const tone of TONES) {
        const bgSpec = resolveMix(semVars[`cg-${tone}-bg`], env);
        const bgComposite = mix(bgSpec.rgb, surf, bgSpec.alpha);
        const bgHover = mix(hoverSpec.rgb, bgComposite, hoverSpec.alpha);
        const inkExpr = semVars[`cg-${tone}-ink`];
        const fgRgb = inkExpr === 'var(--color-ink)' ? inkRgb : resolveMix(inkExpr, env).rgb;
        const ratio = contrast(fgRgb, bgComposite);
        const ratioHover = contrast(fgRgb, bgHover);

        if (LOW_CONTRAST.includes(name)) {
          const minInkHover = contrast(inkRgb, bgHover);
          if (ratioHover + 0.01 < minInkHover) {
            problems.push(`${name} (${surfaceKey}) ${tone} hover: ${ratioHover.toFixed(2)} < ink floor ${minInkHover.toFixed(2)}`);
          }
        } else {
          if (ratio < 4.5) problems.push(`${name} (${surfaceKey}) ${tone}: ${ratio.toFixed(2)} < 4.5`);
          if (ratioHover < 4.5) problems.push(`${name} (${surfaceKey}) ${tone} hover: ${ratioHover.toFixed(2)} < 4.5`);
        }
      }
    }
  }
  assert.deepEqual(problems, [], `语义色对比度（含悬停态）不达标:\n  ${problems.join('\n  ')}`);
}

// ── 3. client/index.html 预加载与零外链（先剥离 HTML 注释；属性顺序无关） ──
{
  const parseAttrs = (tag) => {
    const attrs = {};
    for (const m of tag.matchAll(/\b([a-z0-9-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gi)) {
      const key = m[1].toLowerCase();
      if (key === 'link') continue;
      attrs[key] = m[2] ?? m[3] ?? m[4] ?? '';
    }
    return attrs;
  };
  const links = [...html.matchAll(/<link\b[^>]*>/gi)].map((m) => parseAttrs(m[0]));
  const preloads = links.filter((a) => (a.rel || '').toLowerCase().split(/\s+/).includes('preload'));
  const dmPreload = preloads.find((a) => a.href === '/fonts/dmsans-normal-latin.woff2');
  assert.ok(dmPreload, 'index.html 缺少本地 dmsans-normal-latin.woff2 preload');
  assert.equal((dmPreload.as || '').toLowerCase(), 'font', 'preload 必须带 as="font"');
  assert.equal((dmPreload.type || '').toLowerCase(), 'font/woff2', 'preload 必须带 type="font/woff2"');
  assert.ok(Object.prototype.hasOwnProperty.call(dmPreload, 'crossorigin'), 'preload 必须带 crossorigin 属性');
  assert.notEqual((dmPreload.crossorigin || '').toLowerCase(), 'use-credentials', 'preload crossorigin 不得为 use-credentials');
  assert.doesNotMatch(html, /fonts\.googleapis\.com|fonts\.gstatic\.com/i, 'index.html 禁含外网字体主机');
  assert.ok(!preloads.some((a) => /newsreader/i.test(a.href || '')), 'index.html 不得预加载 newsreader');
}

// ── 4. 抗锯齿条件化、光斑权重、@layer utilities 闭合块与顶栏/侧栏版本号可选中守卫 ──
{
  assert.equal(cssRaw.includes('-*' + '/'), false, 'index.css 禁止出现提前闭合注释序列');
  const webkitSmooth = [...css.matchAll(/-webkit-font-smoothing\s*:\s*antialiased/g)];
  const mozSmooth = [...css.matchAll(/-moz-osx-font-smoothing\s*:\s*grayscale/g)];
  assert.equal(webkitSmooth.length, 2, '应精确仅有两处 -webkit-font-smoothing: antialiased（2dppx + data-cgui-platform="macos"）');
  assert.equal(mozSmooth.length, 2, '应精确仅有两处 -moz-osx-font-smoothing: grayscale（2dppx + data-cgui-platform="macos"）');

  const dppxHeaderMatch = css.match(/@media\s*([^{]*2dppx[^{]*)\{/);
  assert.ok(dppxHeaderMatch, '找不到 2dppx 媒体查询块');
  assert.match(dppxHeaderMatch[1], /-webkit-min-device-pixel-ratio\s*:\s*2/, '抗锯齿媒体查询须含 -webkit-min-device-pixel-ratio: 2');
  assert.match(dppxHeaderMatch[1], /min-resolution\s*:\s*2dppx/, '抗锯齿媒体查询须含 min-resolution: 2dppx');
  const dppxBlock = extractBlockByBrace(css, /@media\s*[^{]*2dppx[^{]*\{/);
  assert.match(dppxBlock, /html\s*\{[^}]*-webkit-font-smoothing\s*:\s*antialiased[^}]*\}/s, 'html -webkit-font-smoothing 必须在 2dppx 内');
  assert.match(dppxBlock, /html\s*\{[^}]*-moz-osx-font-smoothing\s*:\s*grayscale[^}]*\}/s, 'html -moz-osx-font-smoothing 必须在 2dppx 内');
  const macPlatBlock = extractBlockByBrace(css, /:root\[data-cgui-platform="macos"\]\s*\{/);
  assert.ok(macPlatBlock, '找不到 :root[data-cgui-platform="macos"] 条件抗锯齿块');
  assert.match(macPlatBlock, /-webkit-font-smoothing\s*:\s*antialiased/, 'macOS 平台块须启用 -webkit-font-smoothing: antialiased');
  assert.match(macPlatBlock, /-moz-osx-font-smoothing\s*:\s*grayscale/, 'macOS 平台块须启用 -moz-osx-font-smoothing: grayscale');

  assert.match(css, /body\s*\{[^}]*background-image\s*:\s*var\(--cg-ambient-glow,\s*none\)/s, 'body 必须使用 var(--cg-ambient-glow, none)');
  assert.doesNotMatch(css, /:root\[data-cgui-theme[^\]]*\]\s+body\s*\{/, '禁止 :root[data-cgui-theme] body 高权重覆写');
  assert.doesNotMatch(css, /:root\[data-theme="dark"\]\s+body\s*\{/, '禁止 :root[data-theme="dark"] body 高权重覆写');

  const utilBlock = extractBlockByBrace(css, /@layer\s+utilities\s*\{/);
  assert.ok(utilBlock, '找不到闭合的 @layer utilities 块');
  for (const cls of ['.cg-tone-warn', '.cg-tone-err', '.cg-tone-ok', '.cg-tone-info', '.cg-tone-violet', '.cg-bg-hover', '.cg-hover:hover', '.cg-hover-strong:hover', '.cg-tone-hover:hover']) {
    const escaped = cls.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(utilBlock, new RegExp(`${escaped}\\s*\\{`), `${cls} 必须位于 @layer utilities 闭合块内`);
  }
  const toneHoverBody = extractBlockByBrace(utilBlock, /\.cg-tone-hover:hover\s*\{/);
  assert.ok(toneHoverBody, '找不到 .cg-tone-hover:hover 声明体');
  assert.match(toneHoverBody, /background-image\s*:\s*linear-gradient\(\s*var\(--cg-hover\)\s*,\s*var\(--cg-hover\)\s*\)/, '.cg-tone-hover:hover 必须使用 linear-gradient(var(--cg-hover), var(--cg-hover))');

  assert.match(css, /\[data-cgui="panel-dock"\]\s+button:not\(\[data-testid="version-update-btn"\]\)/, 'panel-dock button 须排除 version-update-btn');
  assert.match(css, /header\[data-cgui="topbar"\]\s+button:not\(\[data-testid="version-update-btn"\]\)/, 'topbar button 须排除 version-update-btn（收起态兜底更新位可选中）');
}

console.log('✓ check-r323-surface-tokens: all passed');
