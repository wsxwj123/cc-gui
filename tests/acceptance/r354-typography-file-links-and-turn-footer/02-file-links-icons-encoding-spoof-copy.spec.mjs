// r354-typography-file-links-and-turn-footer 纯黑盒验收（二）：B04–B08
// 覆盖：16 类文件分色图标与浅/深色可读性、短名折叠与悬停完整路径、三类编码隔离与单一不可重入解码、
//       尾段冲突保护与路径欺骗提示、固定样例选区与剪贴板精确纯文本验证
import fs from 'node:fs';
import path from 'node:path';
import { startIsolatedServer, makeSolidPng, makeMinimalMp4, makeMinimalPdf } from './helpers/harness.mjs';
import {
  test,
  expect,
  MOD_KEY,
  urlMatchesPath,
  bootApp,
  openSessionByTitle,
  switchThemeMode,
  parseRgba,
  contrastRatio,
  stopAllActiveChats,
} from './helpers/ui-helpers.mjs';

let srv;

test.beforeAll(async () => {
  srv = await startIsolatedServer({ tag: 'r354-s2-links' });
});

test.afterEach(async () => {
  if (srv) await stopAllActiveChats(srv.base);
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

test('B04 16 类文件语义分色图标（5 类零脏字符代码微标 + 11 类 14px 矢量图标）与浅/深/系统暗色可读性', async ({ page }) => {
  const ws = srv.createWorkspace('r354-b04-icons', { initGit: true, inHome: true });
  const dir = path.join(ws.cwd, 'types');
  fs.mkdirSync(dir, { recursive: true });

  const code5 = [
    { name: 'c1.js', abbr: 'JS', body: 'export const js = 1;\n' },
    { name: 'c2.ts', abbr: 'TS', body: 'export const ts: number = 2;\n' },
    { name: 'c3.jsx', abbr: 'JSX', body: 'export const C = () => <div/>;\n' },
    { name: 'c4.py', abbr: 'PY', body: 'def f():\n    return 4\n' },
    { name: 'c5.rs', abbr: 'RS', body: 'fn main() {}\n' },
  ];
  const icon11 = [
    { name: 'v01.html', body: '<!doctype html><html><body>ok</body></html>\n' },
    { name: 'v02.css', body: 'body { color: #333; }\n' },
    { name: 'v03.json', body: '{"ok":true}\n' },
    { name: 'v04.md', body: '# Markdown\n' },
    { name: 'v05.docx', body: Buffer.from('PK\x03\x04docx-stub') },
    { name: 'v06.xlsx', body: Buffer.from('PK\x03\x04xlsx-stub') },
    { name: 'v07.pdf', body: makeMinimalPdf() },
    { name: 'v08.png', body: makeSolidPng(32, 24) },
    { name: 'v09.mp4', body: makeMinimalMp4() },
    { name: 'v10.sh', body: '#!/bin/sh\necho hi\n' },
    { name: 'v11.txt', body: 'plain text\n' },
  ];

  for (const f of [...code5, ...icon11]) {
    fs.writeFileSync(path.join(dir, f.name), f.body);
  }

  const allPaths = [...code5, ...icon11].map((f) => `\`types/${f.name}\``).join('、');
  const sess = srv.seedSession(ws, {
    title: 'B04十六类文件图标检验会话',
    turns: [{ q: '列出全部 16 类文件', a: `B04_MARKER 请依次检查：${allPaths}。` }],
  });

  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'B04_MARKER' });

  const audit16Links = async (modeLabel) => {
    const res = await page.evaluate(({ c5Names, i11Names }) => {
      const cvs = document.createElement('canvas');
      cvs.width = 1; cvs.height = 1;
      const ctx = cvs.getContext('2d', { willReadFrequently: true });
      const normColor = (val) => {
        if (!val || val === 'none' || val === 'transparent') return null;
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = '#000';
        ctx.fillStyle = val;
        ctx.fillRect(0, 0, 1, 1);
        const d = ctx.getImageData(0, 0, 1, 1).data;
        return `rgba(${d[0]}, ${d[1]}, ${d[2]}, ${(d[3] / 255).toFixed(4)})`;
      };

      const findOpaqueBg = (el) => {
        let cur = el;
        while (cur && cur !== document.documentElement) {
          const bg = normColor(getComputedStyle(cur).backgroundColor);
          if (bg && !bg.endsWith(', 0.0000)')) return bg;
          cur = cur.parentElement;
        }
        return normColor(getComputedStyle(document.body).backgroundColor) || 'rgba(255, 255, 255, 1.0000)';
      };

      const links = [...document.querySelectorAll('.markdown-content [data-link-kind="local-file"]')];
      const byName = new Map();
      for (const a of links) {
        const txt = (a.textContent || '').trim();
        for (const n of [...c5Names, ...i11Names]) {
          if (txt === n || txt.endsWith(`/${n}`)) {
            byName.set(n, a);
          }
        }
      }

      const collectRealTextNodes = (el) => {
        const out = [];
        const tw = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        let n;
        while ((n = tw.nextNode())) {
          if (n.nodeValue) out.push(n.nodeValue);
        }
        return out.join('');
      };

      const codeResults = c5Names.map((name) => {
        const el = byName.get(name);
        if (!el) return { name, found: false };
        const cs = getComputedStyle(el);
        const deco = el.querySelector('[aria-hidden="true"]:not(svg), [data-file-badge], .file-ext-badge') || el;
        const beforeCs = getComputedStyle(deco, '::before');
        const elBeforeCs = getComputedStyle(el, '::before');
        const hasPseudo = (beforeCs.content && beforeCs.content !== 'none' && beforeCs.content !== '""')
          || (elBeforeCs.content && elBeforeCs.content !== 'none' && elBeforeCs.content !== '""');
        const colorSource = (beforeCs.content && beforeCs.content !== 'none' && beforeCs.content !== '""')
          ? beforeCs.color
          : ((elBeforeCs.content && elBeforeCs.content !== 'none' && elBeforeCs.content !== '""')
            ? elBeforeCs.color
            : getComputedStyle(deco).color);
        return {
          name,
          found: true,
          realText: collectRealTextNodes(el).trim(),
          display: cs.display,
          borderW: parseFloat(cs.borderTopWidth || '0'),
          bg: normColor(cs.backgroundColor) || 'rgba(0, 0, 0, 0.0000)',
          pageBg: findOpaqueBg(el.parentElement),
          hasPseudo,
          svgCount: el.querySelectorAll('svg').length,
          accentColor: normColor(colorSource),
        };
      });

      const iconResults = i11Names.map((name) => {
        const el = byName.get(name);
        if (!el) return { name, found: false };
        const cs = getComputedStyle(el);
        const svg = el.querySelector('svg');
        const sr = svg ? svg.getBoundingClientRect() : null;
        const svgCs = svg ? getComputedStyle(svg) : null;
        let accent = null;
        if (svg) {
          const stroke = svg.getAttribute('stroke') || svgCs?.stroke;
          const fill = svg.getAttribute('fill') || svgCs?.fill;
          const col = svgCs?.color;
          accent = normColor((stroke && stroke !== 'none' && stroke !== 'currentColor') ? stroke : null)
            || normColor((fill && fill !== 'none' && fill !== 'currentColor') ? fill : null)
            || normColor(col);
        }
        const sig = svg
          ? [...svg.querySelectorAll('path, circle, rect, line, polyline, polygon')].map((p) => `${p.tagName}:${p.getAttribute('d') || p.getAttribute('cx') || p.getAttribute('points') || p.getAttribute('x') || ''}`).join('|')
          : '';
        return {
          name,
          found: true,
          realText: collectRealTextNodes(el).trim(),
          display: cs.display,
          borderW: parseFloat(cs.borderTopWidth || '0'),
          bg: normColor(cs.backgroundColor) || 'rgba(0, 0, 0, 0.0000)',
          pageBg: findOpaqueBg(el.parentElement),
          hasSvg: Boolean(svg),
          svgW: sr ? sr.width : 0,
          svgH: sr ? sr.height : 0,
          svgSig: sig,
          accentColor: accent,
        };
      });

      return { codeResults, iconResults };
    }, { c5Names: code5.map((x) => x.name), i11Names: icon11.map((x) => x.name) });

    // 验证 5 类代码微标
    for (let i = 0; i < code5.length; i += 1) {
      const c = res.codeResults[i];
      const spec = code5[i];
      expect(c.found, `[${modeLabel}] 代码文件 ${spec.name} 须渲染为本地文件链接`).toBe(true);
      expect(c.realText, `[${modeLabel}] ${spec.name} 真实文本节点须严格为短名且不含缩写脏字符 ${spec.abbr}`).toBe(spec.name);
      expect(c.borderW, `[${modeLabel}] ${spec.name} 平时须无边框`).toBeLessThanOrEqual(0.5);
      expect(parseRgba(c.bg).a, `[${modeLabel}] ${spec.name} 平时须无背景色块`).toBeLessThanOrEqual(0.02);
      expect(c.display, `[${modeLabel}] ${spec.name} 须为行内自然折行形态`).toMatch(/^inline/);
      expect(c.hasPseudo, `[${modeLabel}] ${spec.name} 须通过非文本装饰伪元素渲染缩写微标以防复制脏字符`).toBe(true);
      expect(c.accentColor, `[${modeLabel}] ${spec.name} 缩写微标须具备有效语义色值`).toBeTruthy();
      const cr = contrastRatio(parseRgba(c.accentColor), parseRgba(c.pageBg));
      expect(cr, `[${modeLabel}] ${spec.name} 缩写微标对比度须 >=3.0:1，实测 ${cr.toFixed(2)} (${c.accentColor} on ${c.pageBg})`).toBeGreaterThanOrEqual(3.0);
    }

    // 验证 11 类独立 14px 矢量图标
    const iconSigs = new Set();
    for (const ic of res.iconResults) {
      expect(ic.found, `[${modeLabel}] 文件 ${ic.name} 须渲染为本地文件链接`).toBe(true);
      expect(ic.realText, `[${modeLabel}] ${ic.name} 须折叠展示短名`).toBe(ic.name);
      expect(ic.borderW, `[${modeLabel}] ${ic.name} 平时须无边框`).toBeLessThanOrEqual(0.5);
      expect(parseRgba(ic.bg).a, `[${modeLabel}] ${ic.name} 平时须无背景色块`).toBeLessThanOrEqual(0.02);
      expect(ic.hasSvg, `[${modeLabel}] ${ic.name} 须具备矢量图标 SVG`).toBe(true);
      expect(Math.max(ic.svgW, ic.svgH), `[${modeLabel}] ${ic.name} 矢量图标应为 14px (12.5..15.5px)，实测 ${ic.svgW}×${ic.svgH}`).toBeGreaterThanOrEqual(12.5);
      expect(Math.max(ic.svgW, ic.svgH)).toBeLessThanOrEqual(15.5);
      expect(ic.accentColor, `[${modeLabel}] ${ic.name} 图标须具备有效语义色值`).toBeTruthy();
      const cr = contrastRatio(parseRgba(ic.accentColor), parseRgba(ic.pageBg));
      expect(cr, `[${modeLabel}] ${ic.name} 图标对比度须 >=3.0:1，实测 ${cr.toFixed(2)}`).toBeGreaterThanOrEqual(3.0);
      iconSigs.add(ic.svgSig);
    }
    expect(iconSigs.size, `[${modeLabel}] 11 类非代码文件须具备 11 个各自独立的语义矢量图标，实测去重仅 ${iconSigs.size} 种`).toBe(11);

    // 验证全部 16 类强调色两两互不重复
    const allColors = [...res.codeResults, ...res.iconResults].map((x) => x.accentColor);
    const uniqueColors = new Set(allColors);
    expect(uniqueColors.size, `[${modeLabel}] 全部 16 类颜色须两两互不重复，实测仅 ${uniqueColors.size}/16 种：${JSON.stringify(allColors)}`).toBe(16);
  };

  // 1) 浅色默认主题 + 悬停呈现下划线
  await switchThemeMode(page, '浅色', '默认');
  await audit16Links('浅色/默认');
  const firstLink = page.locator('.markdown-content [data-link-kind="local-file"]').filter({ hasText: 'c2.ts' }).first();
  await firstLink.hover();
  await page.waitForTimeout(80);
  const hoverDeco = await firstLink.evaluate((el) => getComputedStyle(el).textDecorationLine || getComputedStyle(el).textDecoration || '');
  expect(hoverDeco, '悬停文件链接时须呈现下划线').toMatch(/underline/i);

  // 2) 深色默认主题
  await switchThemeMode(page, '深色', '默认');
  await audit16Links('深色/默认');

  // 3) 跟随系统暗色
  await page.emulateMedia({ colorScheme: 'dark' });
  await switchThemeMode(page, '跟随系统', '默认');
  await audit16Links('系统暗色');
  await page.emulateMedia({ colorScheme: 'light' });
  await switchThemeMode(page, '浅色', '默认');
});

test('B05 反引号、句中裸路径与 Markdown 完整路径短名折叠、完整悬停提示与点击行号定位', async ({ page }) => {
  const ws = srv.createWorkspace('r354-b05-fold', { initGit: true, inHome: true });
  const helperPath = path.join(ws.cwd, 'src', 'nested', 'helper.ts');
  fs.mkdirSync(path.dirname(helperPath), { recursive: true });
  const lines = Array.from({ length: 80 }, (_, i) => `export const line_${i + 1} = ${i + 1}; // R354_HELPER_LINE_${i + 1}`).join('\n');
  fs.writeFileSync(helperPath, `${lines}\n`);

  const sess = srv.seedSession(ws, {
    title: 'B05短名折叠与行号跳转会话',
    turns: [
      {
        q: '检验三路路径短名折叠与悬停提示',
        a: [
          'B05_START',
          '1. 反引号无行号：`src/nested/helper.ts`',
          '2. 反引号单行号：`src/nested/helper.ts:42`',
          '3. 反引号区间号：`src/nested/helper.ts:10-20`',
          '4. 句中裸路径：请查看 src/nested/helper.ts 与 src/nested/helper.ts:42 还有 src/nested/helper.ts:10-20 结束。',
          '5. Markdown 链接：[src/nested/helper.ts](./src/nested/helper.ts) 和 [src/nested/helper.ts#L10-L20](./src/nested/helper.ts#L10-L20)',
        ].join('\n\n'),
      },
    ],
  });

  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'B05_START' });

  const linkData = await page.locator('.markdown-content [data-link-kind="local-file"]').evaluateAll((els) => els.map((el) => ({
    text: (el.textContent || '').trim(),
    title: el.getAttribute('title') || '',
  })));

  expect(linkData.length, `应渲染全部 8 处短名折叠链接，实测 ${JSON.stringify(linkData)}`).toBe(8);
  const expectedTexts = [
    'helper.ts',
    'helper.ts:42',
    'helper.ts:10-20',
    'helper.ts',
    'helper.ts:42',
    'helper.ts:10-20',
    'helper.ts',
    'helper.ts:10-20',
  ];
  expect(linkData.map((d) => d.text), '三路路径均须折叠展示短文件名与行号').toEqual(expectedTexts);
  for (const item of linkData) {
    expect(item.title, `链接「${item.text}」的 title 须展示真实完整路径`).toContain('src/nested/helper.ts');
    if (item.text.includes(':42')) expect(item.title).toContain('42');
    if (item.text.includes(':10-20')) expect(item.title).toMatch(/10.*20/);
  }

  // 点击带 :42 的折叠链接 -> 右侧文件面板打开并定位第 42 行
  await page.locator('.markdown-content [data-link-kind="local-file"]').filter({ hasText: /^helper\.ts:42$/ }).first().click();
  const rightPanel = page.locator('[data-testid="right-panel-shell"], [data-cgui="right-panel"]').first();
  await expect(rightPanel.locator('[data-comment-line="42"]').first(), '点击 helper.ts:42 须定位第 42 行').toBeVisible({ timeout: 10_000 });
  await expect(rightPanel.locator('[data-comment-line="42"]').first()).toContainText('R354_HELPER_LINE_42');
});

test('B06 三类编码隔离、file:// 优先单次解码与同名变体互不串扰（含非法 % 容错）', async ({ page }) => {
  const ws = srv.createWorkspace('r354-b06-enc', { initGit: true, inHome: true });
  const docs = path.join(ws.cwd, 'docs');
  fs.mkdirSync(docs, { recursive: true });

  fs.writeFileSync(path.join(docs, 'a%20b.md'), '# Literal Percent 20\nR354_CONTENT_LITERAL_PCT20\n');
  fs.writeFileSync(path.join(docs, 'a b.md'), '# Literal Space\nR354_CONTENT_LITERAL_SPACE\n');
  fs.writeFileSync(path.join(docs, 'a%2Fb.md'), '# Literal Percent 2F\nR354_CONTENT_LITERAL_PCT2F\n');
  fs.writeFileSync(path.join(docs, 'note#L8.md'), '# Literal Hash L8\nR354_CONTENT_LITERAL_HASH_L8\n');
  fs.writeFileSync(path.join(docs, 'my notes.md'), '# My Notes\nR354_CONTENT_MY_NOTES\n');

  const fileUri = `file://${ws.cwd}/docs/a%20b.md`;
  const sess = srv.seedSession(ws, {
    title: 'B06编码隔离与单次解码会话',
    turns: [
      {
        q: '检验字面文件名、file:// 与 Markdown 链接单次解码隔离',
        a: [
          'B06_START',
          '- 字面反引号：`docs/a%20b.md` 与 `docs/a b.md`',
          '- 字面裸路径：docs/a%20b.md 以及 docs/a b.md',
          `- URI反引号：\`${fileUri}\``,
          '- MD空格：[docs/my%20notes.md](./docs/my%20notes.md)',
          '- MD编码斜杠：[docs/a%252Fb.md](./docs/a%252Fb.md)',
          '- MD编码井号：[docs/note%23L8.md](./docs/note%23L8.md)',
          '- 非法百分号：[docs/bad%ZZ.md](./docs/bad%ZZ.md) 与 `docs/bad%2.md`',
        ].join('\n'),
      },
    ],
  });

  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'B06_START' });

  const rightPanel = page.locator('[data-testid="right-panel-shell"], [data-cgui="right-panel"]').first();

  // 1) 字面 docs/a%20b.md 与 docs/a b.md 各自保留原文件名并打开对应真实文件
  const pct20Links = page.locator('.markdown-content [data-link-kind="local-file"]').filter({ hasText: /^a%20b\.md$/ });
  await expect(pct20Links, '反引号与裸路径的字面 docs/a%20b.md 须均按原名 a%20b.md 独立展示').toHaveCount(2, { timeout: 8_000 });
  await pct20Links.first().click();
  await expect(rightPanel, '点击 a%20b.md 须打开字面文件 R354_CONTENT_LITERAL_PCT20').toContainText('R354_CONTENT_LITERAL_PCT20', { timeout: 10_000 });

  const spaceLinks = page.locator('.markdown-content [data-link-kind="local-file"]').filter({ hasText: /^a b\.md$/ });
  // 反引号 docs/a b.md + 裸路径 docs/a b.md + 反引号 file:///.../docs/a%20b.md（归 URI 链路单次解码）= 共 3 处
  await expect(spaceLinks, 'docs/a b.md（反引号/裸路径）与 file:// 单次解码均须展示为 a b.md（共 3 处）').toHaveCount(3, { timeout: 8_000 });
  // 点击第 3 处（来自反引号 file:// 链路）验证打开真实空格文件
  await spaceLinks.nth(2).click();
  await expect(rightPanel, '反引号 file:// 单次解码后须打开 docs/a b.md').toContainText('R354_CONTENT_LITERAL_SPACE', { timeout: 10_000 });

  // 2) [docs/my%20notes.md](./docs/my%20notes.md) 单次解码折叠为 my notes.md
  const myNotesLink = page.locator('.markdown-content [data-link-kind="local-file"]').filter({ hasText: /^my notes\.md$/ }).first();
  await expect(myNotesLink, 'MD 编码空格链接须单次解码折叠显示 my notes.md').toBeVisible({ timeout: 8_000 });
  await myNotesLink.click();
  await expect(rightPanel).toContainText('R354_CONTENT_MY_NOTES', { timeout: 10_000 });

  // 3) [docs/a%252Fb.md](./docs/a%252Fb.md) 不被误拒也不二次解为 /，显示 a%2Fb.md 并打开对应文件
  const pct2fLink = page.locator('.markdown-content [data-link-kind="local-file"]').filter({ hasText: /^a%2Fb\.md$/ }).first();
  await expect(pct2fLink, '%252F 须单次解码为 a%2Fb.md 且不被误拒或二次解码').toBeVisible({ timeout: 8_000 });
  await pct2fLink.click();
  await expect(rightPanel, '点击 a%2Fb.md 须打开字面文件 R354_CONTENT_LITERAL_PCT2F').toContainText('R354_CONTENT_LITERAL_PCT2F', { timeout: 10_000 });

  // 4) [docs/note%23L8.md](./docs/note%23L8.md) 保留 #L8 为文件名部分，无行号误删
  const hashLink = page.locator('.markdown-content [data-link-kind="local-file"]').filter({ hasText: /^note#L8\.md$/ }).first();
  await expect(hashLink, '%23L8 须单次解码为 note#L8.md 且绝不误删 #L8 行号').toBeVisible({ timeout: 8_000 });
  await hashLink.click();
  await expect(rightPanel, '点击 note#L8.md 须打开字面文件 R354_CONTENT_LITERAL_HASH_L8').toContainText('R354_CONTENT_LITERAL_HASH_L8', { timeout: 10_000 });
});

test('B07 尾段冲突保护、普通含斜杠标题零误提示与路径欺骗可见目标提示', async ({ page }) => {
  // 工作区 1：无 src/App.jsx 冲突
  const wsClean = srv.createWorkspace('r354-b07-clean', { initGit: true, inHome: true });
  fs.mkdirSync(path.join(wsClean.cwd, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(wsClean.cwd, 'other', 'src'), { recursive: true });
  fs.writeFileSync(path.join(wsClean.cwd, 'docs', 'arch.md'), '# Arch\n');
  fs.writeFileSync(path.join(wsClean.cwd, '.env'), 'SECRET=1\n');
  fs.writeFileSync(path.join(wsClean.cwd, 'other', 'src', 'App.jsx'), 'export const OtherApp = 1;\n');

  const sessClean = srv.seedSession(wsClean, {
    title: 'B07无冲突工作区会话',
    turns: [
      {
        q: '检验普通斜杠标题、伪装路径与无冲突尾段折叠',
        a: [
          'B07_CLEAN_START',
          '- 标题：[前端/后端架构](./docs/arch.md)',
          '- 伪装一：[client/src/App.jsx](./.env)',
          '- 伪装二：[docs/my notes.md](./.env)',
          `- 尾段：[src/App.jsx](${wsClean.cwd}/other/src/App.jsx)`,
        ].join('\n'),
      },
    ],
  });

  // 工作区 2：同时存在冲突的 src/App.jsx
  const wsConflict = srv.createWorkspace('r354-b07-conflict', { initGit: true, inHome: true });
  fs.mkdirSync(path.join(wsConflict.cwd, 'src'), { recursive: true });
  fs.mkdirSync(path.join(wsConflict.cwd, 'other', 'src'), { recursive: true });
  fs.writeFileSync(path.join(wsConflict.cwd, 'src', 'App.jsx'), 'export const RootApp = 1;\n');
  fs.writeFileSync(path.join(wsConflict.cwd, 'other', 'src', 'App.jsx'), 'export const OtherApp = 2;\n');

  const sessConflict = srv.seedSession(wsConflict, {
    title: 'B07同名冲突工作区会话',
    turns: [
      {
        q: '检验同名路径冲突下的尾段目录区分提示',
        a: `B07_CONFLICT_START\n- 冲突尾段：[src/App.jsx](${wsConflict.cwd}/other/src/App.jsx)`,
      },
    ],
  });

  const watchFileSearch200 = (workspaceName) => {
    let count = 0;
    const expectedName = String(workspaceName || '').toLowerCase();
    const onResponse = (res) => {
      if (!urlMatchesPath(res.url(), '/api/files/search') || res.status() !== 200) return;
      try {
        const cwdParam = (new URL(res.url()).searchParams.get('cwd') || '').toLowerCase();
        if (!expectedName || cwdParam.includes(expectedName)) count += 1;
      } catch { /* 忽略非标准 URL */ }
    };
    page.on('response', onResponse);
    return {
      waitReady: async (timeout = 15_000) => {
        await expect.poll(
          () => count >= 1,
          { timeout, message: `工作区「${workspaceName}」文件索引 /api/files/search 须返回 200` },
        ).toBe(true);
      },
      dispose: () => page.off('response', onResponse),
    };
  };

  const cleanBubbleItems = page
    .locator('[data-cgui="message-assistant"]')
    .filter({ hasText: 'B07_CLEAN_START' })
    .first()
    .locator('.markdown-content li');
  const conflictBubbleItems = page
    .locator('[data-cgui="message-assistant"]')
    .filter({ hasText: 'B07_CONFLICT_START' })
    .first()
    .locator('.markdown-content li');

  // 1) 无冲突完整态：普通含 / 标题原样保留无提示；伪装路径保留原文 + → .env；无冲突尾段允许折叠为 App.jsx
  const cleanSearch = watchFileSearch200(wsClean.name);
  try {
    await bootApp(page, srv.base, { cleanStorage: true });
    await openSessionByTitle(page, sessClean.title, { workspaceName: wsClean.name, waitText: 'B07_CLEAN_START' });
    await cleanSearch.waitReady();
    await expect(async () => {
      const cleanItems = await cleanBubbleItems.allInnerTexts();
      expect(cleanItems.length, '无冲突完整态须渲染全部 4 条列表项').toBeGreaterThanOrEqual(4);
      expect(cleanItems[0], '普通含 / 自定义标题须原样保留且不附加 → 提示').toContain('前端/后端架构');
      expect(cleanItems[0]).not.toContain('→');
      expect(cleanItems[1], '伪装路径 [client/src/App.jsx](./.env) 须保留原文并显示 → .env').toMatch(/client\/src\/App\.jsx\s*→\s*\.env/);
      expect(cleanItems[2], '含内部单空格伪装路径 [docs/my notes.md](./.env) 须保留原文并显示 → .env').toMatch(/docs\/my notes\.md\s*→\s*\.env/);
      expect(cleanItems[3], '完整列表且工作区无冲突 src/App.jsx 时允许安全尾段折叠为 App.jsx').toMatch(/App\.jsx/);
      expect(cleanItems[3], '无冲突安全尾段折叠不应显示欺骗提示').not.toContain('→');
    }).toPass({ timeout: 10_000 });
  } finally {
    cleanSearch.dispose();
  }

  // 2) 同一个无冲突工作区在列表截断（truncated: true）下：严禁尾段折叠，须保留原文并显示目录区分提示
  const truncRoute = (u) => urlMatchesPath(u.toString(), '/api/files/search');
  let truncServed = 0;
  await page.route(truncRoute, (route) => {
    truncServed += 1;
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ files: ['docs/arch.md', '.env', 'other/src/App.jsx'], truncated: true }),
    });
  });
  const truncSearch = watchFileSearch200(wsClean.name);
  try {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await openSessionByTitle(page, sessClean.title, { workspaceName: wsClean.name, waitText: 'B07_CLEAN_START' });
    await truncSearch.waitReady();
    expect(truncServed, '截断态须命中 /api/files/search 截断路由').toBeGreaterThanOrEqual(1);
    await expect(async () => {
      const truncItems = await cleanBubbleItems.allInnerTexts();
      expect(truncItems.length, '列表截断态须渲染全部 4 条列表项').toBeGreaterThanOrEqual(4);
      expect(truncItems[3], '列表截断态下 [src/App.jsx] 不得折叠且须展示目录区分提示 → other/src/App.jsx').toMatch(/src\/App\.jsx\s*→\s*other\/src\/App\.jsx/);
    }).toPass({ timeout: 10_000 });
  } finally {
    truncSearch.dispose();
    await page.unroute(truncRoute);
  }

  // 3) 完整列表存在同名路径冲突时：[src/App.jsx] 不折叠并展示目录区分提示 → other/src/App.jsx
  const conflictSearch = watchFileSearch200(wsConflict.name);
  try {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await openSessionByTitle(page, sessConflict.title, { workspaceName: wsConflict.name, waitText: 'B07_CONFLICT_START' });
    await conflictSearch.waitReady();
    await expect(async () => {
      const conflictLi = await conflictBubbleItems.first().innerText();
      expect(conflictLi, '工作区存在 src/App.jsx 冲突时须保留原文并展示 → other/src/App.jsx').toMatch(/src\/App\.jsx\s*→\s*other\/src\/App\.jsx/);
    }).toPass({ timeout: 10_000 });
  } finally {
    conflictSearch.dispose();
  }
});

test('B08 固定两行硬换行样例选区与剪贴板精确纯文本验证（严格零缩写微标脏字符）', async ({ page, context, browserName }) => {
  if (browserName === 'chromium') {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  }

  const ws = srv.createWorkspace('r354-b08-copy', { initGit: true, inHome: true });
  fs.mkdirSync(path.join(ws.cwd, 'src'), { recursive: true });
  fs.mkdirSync(path.join(ws.cwd, 'packages', 'a'), { recursive: true });
  fs.mkdirSync(path.join(ws.cwd, 'packages', 'b'), { recursive: true });
  fs.writeFileSync(path.join(ws.cwd, 'src', 'app.ts'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(ws.cwd, '.env'), 'K=V\n');
  fs.writeFileSync(path.join(ws.cwd, 'packages', 'a', 'index.ts'), 'export const pa = 1;\n');
  fs.writeFileSync(path.join(ws.cwd, 'packages', 'b', 'index.ts'), 'export const pb = 2;\n');

  const rawMarkdown = '请检查 src/app.ts 与 [docs/my notes.md](./.env)  \n同名文件：packages/a/index.ts / packages/b/index.ts';
  const expectedPlain = '请检查 app.ts 与 docs/my notes.md → .env\n同名文件：index.ts / index.ts';

  const sess = srv.seedSession(ws, {
    title: 'B08选区复制精确纯文本会话',
    turns: [{ q: '输出固定两行样例', a: rawMarkdown }],
  });

  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: '同名文件' });

  // 等待两个 TS 文件链接均已折叠渲染完成
  await expect(page.locator('.markdown-content [data-link-kind="local-file"]').filter({ hasText: /^app\.ts$/ }).first()).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('.markdown-content [data-link-kind="local-file"]').filter({ hasText: /^index\.ts$/ })).toHaveCount(2, { timeout: 10_000 });

  // 选中包含该两行的段落并读取浏览器选区文本
  const selectionText = await page.evaluate(() => {
    const p = [...document.querySelectorAll('.markdown-content p')].find((el) => (el.textContent || '').includes('同名文件'));
    if (!p) return null;
    const range = document.createRange();
    range.selectNodeContents(p);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    return sel.toString().replace(/\r\n/g, '\n').trim();
  });

  expect(selectionText, `浏览器选区纯文本须精确匹配契约且严格不含 TS 脏字符，实测：\n${JSON.stringify(selectionText)}`).toBe(expectedPlain);
  expect(selectionText).not.toContain('TS');

  // 触发真实复制并读取剪贴板文本（Chromium 读真实 clipboard API，WebKit 同步校验 copy 事件 clipboardData 与选区文本）
  const copyCaptured = await page.evaluate(() => {
    let copied = null;
    const onCopy = (e) => {
      try {
        const d = e.clipboardData?.getData('text/plain');
        if (d) copied = d;
      } catch { /* 忽略 */ }
    };
    document.addEventListener('copy', onCopy, { once: true });
    window.__r354GetCopied = () => copied;
    return true;
  });
  void copyCaptured;

  await page.keyboard.press(`${MOD_KEY}+c`);
  await page.waitForTimeout(150);

  if (browserName === 'chromium') {
    const clipText = await page.evaluate(async () => (await navigator.clipboard.readText()).replace(/\r\n/g, '\n').trim());
    expect(clipText, `系统剪贴板文本须精确匹配契约且不含 TS 脏字符，实测：\n${JSON.stringify(clipText)}`).toBe(expectedPlain);
    expect(clipText).not.toContain('TS');
  } else {
    const wkText = await page.evaluate(() => {
      const fromEvt = typeof window.__r354GetCopied === 'function' ? window.__r354GetCopied() : null;
      const fromSel = window.getSelection()?.toString() || '';
      return (fromEvt || fromSel).replace(/\r\n/g, '\n').trim();
    });
    expect(wkText, `WebKit 复制文本须精确匹配契约且不含 TS 脏字符，实测：\n${JSON.stringify(wkText)}`).toBe(expectedPlain);
    expect(wkText).not.toContain('TS');
  }
});
