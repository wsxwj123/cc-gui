// r347 黑盒验收（UI 五）：代码/HTML源码/Diff 独立实心圆 + 与行号、Markdown 块级评论与 DOM 合法性、块评与划选并存、跨平台路径与 280px/375px 响应式触屏
// 覆盖：T22(B22)、T23(B23)、T24(B24)、T25(B25)、T27(B27)
// 依据：.devflow/r347-visual-canvas-annotations-接口.md（§1.1, §1.2, §1.3, B22–B25, B27）
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createIsolatedServer, uniq } from './helpers/harness.mjs';
import { makePng } from './helpers/media-fixtures.mjs';
import {
  assertDistBuilt,
  composerBox,
  expect,
  openDiffPanel,
  openFileInExplorer,
  openFilesPanel,
  openSeededSession,
  prepareApp,
  rightPanel,
  selectTextInElement,
  test,
  waitImgDecoded,
} from './helpers/ui-helpers.mjs';

async function assertIndependentPlusAndLineNum(rowLocator, expectedLineNum, label) {
  await rowLocator.scrollIntoViewIfNeeded();
  await rowLocator.hover();
  const plusBtn = rowLocator.locator('[data-testid="code-line-comment-btn"]').first();
  const numCell = rowLocator.locator('[data-testid="code-line-number"]').first();
  await expect(plusBtn, `${label}: 悬停须显现独立 [data-testid="code-line-comment-btn"]`).toBeVisible({ timeout: 6_000 });
  await expect(numCell, `${label}: 须存在独立行号单元格 [data-testid="code-line-number"]`).toBeVisible({ timeout: 6_000 });
  await expect(numCell).toContainText(String(expectedLineNum));

  const metrics = await rowLocator.evaluate((row) => {
    const btn = row.querySelector('[data-testid="code-line-comment-btn"]');
    const num = row.querySelector('[data-testid="code-line-number"]');
    if (!btn || !num) return null;
    const bRect = btn.getBoundingClientRect();
    const nRect = num.getBoundingClientRect();
    const bStyle = getComputedStyle(btn);
    const nStyle = getComputedStyle(num);
    return {
      btnRight: bRect.right,
      btnWidth: bRect.width,
      btnHeight: bRect.height,
      btnRadius: parseFloat(bStyle.borderTopLeftRadius) || 0,
      btnBg: bStyle.backgroundColor,
      numLeft: nRect.left,
      numRight: nRect.right,
      numAlign: nStyle.textAlign,
    };
  });
  expect(metrics, `${label}: 须可测量加号与行号几何位置`).not.toBeNull();
  expect(
    metrics.btnRight,
    `${label}: 最左侧实心圆 + 绝不得遮挡右侧行号 (btnRight=${metrics.btnRight}, numLeft=${metrics.numLeft})`,
  ).toBeLessThanOrEqual(metrics.numLeft + 1.5);
  expect(metrics.btnRadius, `${label}: 加号按钮须为实心圆形/圆角`).toBeGreaterThanOrEqual(4);
  expect(metrics.btnBg, `${label}: 加号按钮须具实底背景`).not.toMatch(/rgba\(\s*0,\s*0,\s*0,\s*0\s*\)|transparent/);
  expect(metrics.numAlign, `${label}: 行号单元格须右对齐`).toMatch(/right|end/i);
  return { plusBtn, numCell };
}

test('T22 [B22·代码文件独立实心圆 + 与行号] .js/.py 含横向滚动超长行：最左侧实心圆 + 不遮挡右对齐行号，单/多行评论框夹紧可视宽度', async ({ page }) => {
  assertDistBuilt();
  const inst = await createIsolatedServer('ui-t22');
  try {
    const jsLines = [
      '// R347 代码装订区测试 .js',
      'export function processOrder(items) {',
      '  const cleaned = items.filter(Boolean);',
      '  let sum = 0;',
      '  for (const item of cleaned) {',
      '    sum += Number(item.price || 0);',
      '  }',
      '  const tax = sum * 0.08;',
      `  const VERY_LONG_HORIZONTAL_LINE_9 = "${'LONG_SEGMENT_ALPHA_BETA_'.repeat(30)}"; // LINE_9_END`,
      '  const discount = sum > 100 ? 10 : 0;',
      '  const total = sum + tax - discount;',
      '  return { sum, tax, discount, total, VERY_LONG_HORIZONTAL_LINE_9 };',
      '}',
    ];
    inst.writeWsFile('src/order.js', `${jsLines.join('\n')}\n`);
    inst.writeWsFile('src/calc.py', [
      '# R347 Python 装订区测试',
      'def compute(values):',
      '    total = 0',
      '    for v in values:',
      '        total += v',
      '    scale = 1.0',
      '    offset = 0.5',
      '    result = total * scale',
      '    very_long_py_line_9 = "' + 'PY_LONG_TOKEN_'.repeat(30) + '"',
      '    return result + offset',
    ].join('\n') + '\n');

    const sid = crypto.randomUUID();
    const title = `R347_T22_${uniq()}`;
    inst.seedSession(sid, title);

    await prepareApp(page, inst.baseURL, {
      seedStorage: { 'cgui-panel-widths': JSON.stringify({ files: 480 }) },
    });
    await openSeededSession(page, title, { workspaceName: inst.workspaceName });

    await openFilesPanel(page);
    await openFileInExplorer(page, 'src', 'order.js');
    const panel = rightPanel(page);
    const panelBox = await panel.boundingBox();

    // 1) 悬停第 9 行（超长行）验证独立实心圆 + 与右对齐行号 9
    const line9 = panel.locator('[data-comment-line="9"]').first();
    await expect(line9).toBeVisible({ timeout: 10_000 });
    const { plusBtn } = await assertIndependentPlusAndLineNum(line9, 9, 'order.js 第 9 行');

    // 横向滚动超长代码容器后点击 +，验证评论框夹紧在可视宽度内不溢出右侧面板边界
    await panel.evaluate((root) => {
      const scroller = [...root.querySelectorAll('*')].find((el) => el.scrollWidth > el.clientWidth + 100);
      if (scroller) scroller.scrollLeft = 260;
    });
    await plusBtn.click();

    const input = page.locator('[data-testid="inline-comment-input"]').first();
    const submitBtn = page.locator('[data-testid="inline-comment-submit-btn"]').first();
    await expect(input).toBeVisible({ timeout: 6_000 });
    await expect(submitBtn).toContainText(/添加评论/);

    const inputBox = await input.boundingBox();
    expect(inputBox.x, '横向滚动后评论框左边缘须在面板可视区内').toBeGreaterThanOrEqual(panelBox.x - 2);
    expect(inputBox.x + inputBox.width, '横向滚动后评论框右边缘须夹紧在面板可视宽度内').toBeLessThanOrEqual(panelBox.x + panelBox.width + 2);

    // Shift+点击第 12 行扩展为多行选区并提交
    const line12 = panel.locator('[data-comment-line="12"]').first();
    await line12.hover();
    const btn12 = line12.locator('[data-testid="code-line-comment-btn"]').first();
    if (await btn12.isVisible().catch(() => false)) {
      await btn12.click({ modifiers: ['Shift'] });
    } else {
      await line12.click({ modifiers: ['Shift'] });
    }
    await input.fill('检查第 9 到 12 行折扣与超长常量');
    await submitBtn.click();
    await expect(input).toBeHidden({ timeout: 6_000 });

    await expect(page.locator('[data-testid="composer-context-chip"][data-chip-kind="code-comment"]')).toHaveCount(1, { timeout: 8_000 });

    // 2) 同样验证 .py 文件第 9 行独立实心圆 + 与右对齐行号
    await openFileInExplorer(page, 'src', 'calc.py');
    const pyLine9 = panel.locator('[data-comment-line="9"]').first();
    await expect(pyLine9).toBeVisible({ timeout: 10_000 });
    await assertIndependentPlusAndLineNum(pyLine9, 9, 'calc.py 第 9 行');
  } finally {
    await inst.stop();
  }
});

test('T23 [B23·HTML 源码与 Diff 批注行号+加号] HTML 代码视图与文件改动审查 Diff 面板均具独立实心圆 + 与右对齐行号且生成 code-comment 芯片', async ({ page }) => {
  assertDistBuilt();
  const inst = await createIsolatedServer('ui-t23');
  try {
    inst.writeWsFile('site/view.html', [
      '<!doctype html>',
      '<html lang="zh-CN">',
      '<body>',
      '  <h1 id="title">HTML_SOURCE_TEST</h1>',
      '  <p>HTML 代码视图行内评论验证</p>',
      '</body>',
      '</html>',
    ].join('\n') + '\n');
    const oldDiffSrc = 'export const VERSION = 1;\nexport function greet() {\n  return "old";\n}\n';
    const newDiffSrc = 'export const VERSION = 2;\nexport function greet(name) {\n  return `hello ${name}`;\n}\n';
    inst.writeWsFile('src/diff-target.js', oldDiffSrc);

    execFileSync('git', ['init'], { cwd: inst.ws, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@r347.local'], { cwd: inst.ws, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'R347 Test'], { cwd: inst.ws, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: inst.ws, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'base'], { cwd: inst.ws, stdio: 'ignore' });
    const diffFile = inst.writeWsFile('src/diff-target.js', newDiffSrc);

    const sid = crypto.randomUUID();
    const title = `R347_T23_${uniq()}`;
    inst.seedSession(sid, title, {
      toolCalls: [
        {
          name: 'Edit',
          input: {
            file_path: diffFile,
            old_string: oldDiffSrc,
            new_string: newDiffSrc,
          },
          result: 'File edited successfully.',
        },
      ],
    });

    await prepareApp(page, inst.baseURL, {
      seedStorage: { 'cgui-panel-widths': JSON.stringify({ files: 500, changes: 520 }) },
    });
    await openSeededSession(page, title, { workspaceName: inst.workspaceName });

    // 1) 文件浏览器打开 site/view.html 切至「代码」视图
    await openFilesPanel(page);
    await openFileInExplorer(page, 'site', 'view.html');
    const panel = rightPanel(page);
    const codeTab = panel.getByRole('button', { name: /^代码$|^源码$/ }).first();
    await expect(codeTab, 'HTML 预览须提供「代码/源码」切换按钮').toBeVisible({ timeout: 10_000 });
    await codeTab.click();

    const htmlLine4 = panel.locator('[data-comment-line="4"]').first();
    await expect(htmlLine4).toBeVisible({ timeout: 10_000 });
    const { plusBtn: htmlPlus } = await assertIndependentPlusAndLineNum(htmlLine4, 4, 'HTML 代码视图第 4 行');
    await htmlPlus.click();
    await page.locator('[data-testid="inline-comment-input"]').first().fill('HTML 标题标签微调');
    await page.locator('[data-testid="inline-comment-submit-btn"]').first().click();

    const codeChips = page.locator('[data-testid="composer-context-chip"][data-chip-kind="code-comment"]');
    await expect(codeChips, 'HTML 源码评论须生成 code-comment 芯片').toHaveCount(1, { timeout: 8_000 });

    // 2) 文件改动审查 Diff 面板悬停带行号变更行并提交评论
    const diffPanel = await openDiffPanel(page);
    const changedFile = diffPanel.getByText('diff-target.js', { exact: false }).first();
    await expect(changedFile, 'Diff 面板须列出修改后的 diff-target.js').toBeVisible({ timeout: 10_000 });
    await changedFile.click();
    await page.waitForTimeout(300);

    // 寻找带 code-line-number 的变更行
    const diffLineRow = diffPanel.locator('[data-comment-line], tr, div').filter({
      has: diffPanel.locator('[data-testid="code-line-number"]'),
    }).filter({ hasText: /hello|VERSION = 2/ }).first();
    await expect(diffLineRow, 'Diff 变更行须渲染独立行号与加号槽').toBeVisible({ timeout: 10_000 });
    await diffLineRow.hover();

    const diffPlus = diffLineRow.locator('[data-testid="code-line-comment-btn"]').first();
    const diffNum = diffLineRow.locator('[data-testid="code-line-number"]').first();
    await expect(diffPlus).toBeVisible({ timeout: 6_000 });
    await expect(diffNum).toBeVisible();
    const diffGeom = await diffLineRow.evaluate((row) => {
      const b = row.querySelector('[data-testid="code-line-comment-btn"]')?.getBoundingClientRect();
      const n = row.querySelector('[data-testid="code-line-number"]')?.getBoundingClientRect();
      return b && n ? { btnRight: b.right, numLeft: n.left } : null;
    });
    expect(diffGeom && diffGeom.btnRight <= diffGeom.numLeft + 1.5, 'Diff 加号绝不得遮挡行号').toBe(true);

    await diffPlus.click();
    await page.locator('[data-testid="inline-comment-input"]').first().fill('Diff 变更行校验空参处理');
    await page.locator('[data-testid="inline-comment-submit-btn"]').first().click();
    await expect(codeChips, 'Diff 批注须追加第 2 张 code-comment 芯片').toHaveCount(2, { timeout: 8_000 });
  } finally {
    await inst.stop();
  }
});

test('T24 [B24·Markdown 块级右侧 + / C 键与 DOM 合法性] 松列表/引用/表格/代码块单 + 防嵌套、图表跳过、列表项内嵌与表外包裹、输入框/弹窗按 C 防误触', async ({ page }) => {
  assertDistBuilt();
  const inst = await createIsolatedServer('ui-t24');
  try {
    inst.writeWsFile('docs/blocks.md', [
      '# Markdown 块级评论综合样本',
      '',
      '首段普通说明正文，用于验证 C 快捷键触发块评论。',
      '',
      '- 松列表项第一段内容 LOOSE_LI_P1',
      '',
      '  松列表项第二段内容 LOOSE_LI_P2',
      '',
      '> 引用块第一段 QUOTE_P1',
      '>',
      '> 引用块第二段 QUOTE_P2',
      '',
      '| 列名 | 数值 |',
      '| :--- | :---: |',
      '| TABLE_CELL_A | 100 |',
      '| TABLE_CELL_B | 200 |',
      '',
      '```js',
      'const codeBlockDemo = "NORMAL_CODE_BLOCK";',
      '```',
      '',
      '```mermaid',
      'graph LR',
      '  A[Start] --> B[End]',
      '```',
      '',
    ].join('\n'));

    const sid = crypto.randomUUID();
    const title = `R347_T24_${uniq()}`;
    inst.seedSession(sid, title);

    await prepareApp(page, inst.baseURL, {
      seedStorage: { 'cgui-panel-widths': JSON.stringify({ files: 540 }) },
    });
    await openSeededSession(page, title, { workspaceName: inst.workspaceName });

    await openFilesPanel(page);
    await openFileInExplorer(page, 'docs', 'blocks.md');
    const panel = rightPanel(page);

    // 1) 松列表项（内含 2 个 <p>）：悬停时整个 <li> 内仅 1 个 md-block-comment-btn（无嵌套双 +），且展开的评论卡合法内嵌于 <li> 末尾
    const looseLi = panel.locator('li').filter({ hasText: 'LOOSE_LI_P1' }).first();
    await expect(looseLi).toBeVisible({ timeout: 10_000 });
    await looseLi.hover();
    const liBtns = looseLi.locator('[data-testid="md-block-comment-btn"]');
    await expect(liBtns, '松列表项仅允许 1 个右侧 + 按钮，绝无嵌套双 +').toHaveCount(1, { timeout: 6_000 });
    const tipAttr = `${await liBtns.first().getAttribute('title') || ''} ${await liBtns.first().getAttribute('aria-label') || ''}`;
    expect(tipAttr, '块级 + 按钮提示须含「评论 (C)」').toMatch(/评论.*\(C\)|评论/i);

    await liBtns.first().click();
    const liCard = panel.locator('[data-testid="md-inline-comment-card"]').first();
    await expect(liCard).toBeVisible({ timeout: 6_000 });
    const liCardLegal = await liCard.evaluate((card) => {
      const parentLi = card.closest('li');
      const directInUlOrOl = card.parentElement && ['UL', 'OL'].includes(card.parentElement.tagName);
      return Boolean(parentLi) && !directInUlOrOl;
    });
    expect(liCardLegal, '列表项评论卡必须合法内嵌于 <li> 内部，绝不可直接插入 <ul>/<ol> 作为非法子元素').toBe(true);
    await page.keyboard.press('Escape');
    await expect(liCard).toBeHidden({ timeout: 5_000 });

    // 2) 引用块（内含 2 段）：悬停仅 1 个右侧 +（无嵌套双 +）
    const bq = panel.locator('blockquote').filter({ hasText: 'QUOTE_P1' }).first();
    await bq.scrollIntoViewIfNeeded();
    await bq.hover();
    await expect(bq.locator('[data-testid="md-block-comment-btn"]'), '引用块仅允许 1 个右侧 + 按钮').toHaveCount(1, { timeout: 6_000 });

    // 3) 表格：悬停显示 1 个 +，点击后评论卡置于 <table> 外部独立包裹容器（保持 HTML 合法）
    const tbl = panel.locator('table').filter({ hasText: 'TABLE_CELL_A' }).first();
    await tbl.scrollIntoViewIfNeeded();
    await tbl.hover();
    const tblBtn = panel.locator('[data-testid="md-block-comment-btn"]:visible').first();
    await expect(tblBtn, '表格悬停须显现右侧 + 按钮').toBeVisible({ timeout: 6_000 });
    await tblBtn.click();
    const tblCard = panel.locator('[data-testid="md-inline-comment-card"]').first();
    await expect(tblCard).toBeVisible({ timeout: 6_000 });
    const tblCardOutsideTable = await tblCard.evaluate((card) => !card.closest('table'));
    expect(tblCardOutsideTable, '表格评论卡必须位于 <table> 外部独立包裹容器，绝不可插入 table/tbody/tr 内部').toBe(true);
    await page.keyboard.press('Escape');
    await expect(tblCard).toBeHidden({ timeout: 5_000 });

    // 4) 普通代码块显示 +，特殊图表块（mermaid）跳过不显示 +
    const normalPre = panel.locator('pre').filter({ hasText: 'NORMAL_CODE_BLOCK' }).first();
    await normalPre.scrollIntoViewIfNeeded();
    await normalPre.hover();
    await expect(panel.locator('[data-testid="md-block-comment-btn"]:visible').first(), '普通代码块须支持块级 + 按钮').toBeVisible({ timeout: 6_000 });

    const mermaidBlock = panel.locator('[data-language="mermaid"], .mermaid, pre').filter({ hasText: /graph LR|Start/ }).first();
    if (await mermaidBlock.isVisible().catch(() => false)) {
      await mermaidBlock.scrollIntoViewIfNeeded();
      await mermaidBlock.hover();
      await page.waitForTimeout(200);
      await expect(mermaidBlock.locator('[data-testid="md-block-comment-btn"]'), '特殊图表块须跳过不显示块级 +').toHaveCount(0);
    }

    // 5) 悬停普通段落按 C 键展开评论卡；当焦点在左侧聊天输入框时按 c 仅输入字符不误触发
    const firstPara = panel.getByText('首段普通说明正文').first();
    await firstPara.scrollIntoViewIfNeeded();
    await firstPara.hover();
    await page.keyboard.press('c');
    await expect(panel.locator('[data-testid="md-inline-comment-card"]').first(), '悬停块按 C 须展开块级评论卡').toBeVisible({ timeout: 6_000 });
    await page.keyboard.press('Escape');
    await expect(panel.locator('[data-testid="md-inline-comment-card"]')).toHaveCount(0, { timeout: 5_000 });

    // 焦点在聊天输入框时按 c 绝不误触发评论卡
    await firstPara.hover();
    await composerBox(page).click();
    await page.keyboard.press('c');
    await expect(composerBox(page)).toHaveValue('c');
    await expect(panel.locator('[data-testid="md-inline-comment-card"]'), '焦点在输入框时按 c 绝不得误触发 Markdown 块级评论卡').toHaveCount(0);
  } finally {
    await inst.stop();
  }
});

test('T25 [B25·Markdown 块评论与划选并存] 同文档段落块右侧 + 与划选浮动「+ 评论」各自生成 doc-comment 芯片互不冲突且保留轻柔高亮', async ({ page }) => {
  assertDistBuilt();
  const inst = await createIsolatedServer('ui-t25');
  try {
    inst.writeWsFile('docs/coexist.md', [
      '# 块评论与划选并存测试',
      '',
      'FIRST_BLOCK_PARAGRAPH 第一段整块评论目标正文内容。',
      '',
      'SECOND_SELECT_PARAGRAPH 第二段用于部分文字划选目标关键词 HIGHLIGHT_SPAN_TARGET 演示。',
      '',
    ].join('\n'));

    const sid = crypto.randomUUID();
    const title = `R347_T25_${uniq()}`;
    inst.seedSession(sid, title);

    await prepareApp(page, inst.baseURL, {
      seedStorage: { 'cgui-panel-widths': JSON.stringify({ files: 520 }) },
    });
    await openSeededSession(page, title, { workspaceName: inst.workspaceName });

    await openFilesPanel(page);
    await openFileInExplorer(page, 'docs', 'coexist.md');
    const panel = rightPanel(page);

    const p1 = panel.locator('p').filter({ hasText: 'FIRST_BLOCK_PARAGRAPH' }).first();
    const p2 = panel.locator('p').filter({ hasText: 'SECOND_SELECT_PARAGRAPH' }).first();
    await expect(p1).toBeVisible({ timeout: 10_000 });
    await expect(p2).toBeVisible({ timeout: 10_000 });

    const bgBeforeP1 = await p1.evaluate((el) => getComputedStyle(el).backgroundColor);

    // 1) 第 1 段走块右侧 + 提交评论
    await p1.hover();
    const blockPlus = panel.locator('[data-testid="md-block-comment-btn"]:visible').first();
    await expect(blockPlus).toBeVisible({ timeout: 6_000 });
    await blockPlus.click();
    await expect(panel.locator('[data-testid="md-inline-comment-card"]').first()).toBeVisible({ timeout: 6_000 });
    await page.locator('[data-testid="inline-comment-input"]').first().fill('整段结构优化建议');
    await page.locator('[data-testid="inline-comment-submit-btn"]').first().click();

    const docChips = page.locator('[data-testid="composer-context-chip"][data-chip-kind="doc-comment"]');
    await expect(docChips).toHaveCount(1, { timeout: 8_000 });

    // 2) 第 2 段划选部分文字点击浮动「+ 评论」提交
    await selectTextInElement(p2, 'HIGHLIGHT_SPAN_TARGET');
    const selTrigger = page.locator('[data-testid="selection-comment-trigger"]').first();
    await expect(selTrigger, '划选文字须浮现 [data-testid="selection-comment-trigger"]').toBeVisible({ timeout: 6_000 });
    await selTrigger.click();
    await page.locator('[data-testid="inline-comment-input"]').first().fill('精准划选术语修订');
    await page.locator('[data-testid="inline-comment-submit-btn"]').first().click();

    await expect(docChips, '块评论与划选评论并存须生成 2 张 doc-comment 芯片互不冲突').toHaveCount(2, { timeout: 8_000 });

    // 3) 验证被评论的第 1 块保留轻柔高亮视觉标记（背景色或标注态类名/属性变化）
    const p1Highlight = await p1.evaluate((el, beforeBg) => {
      const cs = getComputedStyle(el);
      const wrap = el.parentElement;
      const wrapBg = wrap ? getComputedStyle(wrap).backgroundColor : '';
      return {
        bgChanged: cs.backgroundColor !== beforeBg || (wrapBg && wrapBg !== 'rgba(0, 0, 0, 0)' && wrapBg !== 'transparent'),
        hasAttr: Boolean(
          el.getAttribute('data-commented')
          || el.getAttribute('data-has-comment')
          || wrap?.getAttribute('data-commented')
          || /comment|highlight|annotated/i.test(`${el.className} ${wrap?.className || ''}`),
        ),
      };
    }, bgBeforeP1);
    expect(p1Highlight.bgChanged || p1Highlight.hasAttr, '被评论 Markdown 块须保留轻柔高亮标记').toBe(true);
  } finally {
    await inst.stop();
  }
});

test('T27 [B27·跨平台路径、280px 窄屏与 375px 触屏] Windows/中文空格路径、280px 工具条紧凑折行不溢出、375px 触屏绘制不误滚且轻点显隐 Markdown +', async ({ browser }) => {
  assertDistBuilt();
  const inst = await createIsolatedServer('ui-t27');
  try {
    // 准备中文空格子目录图片与 Markdown 文档（兼容跨平台路径测试）
    inst.writeWsFile('中文 子目录/demo pic.png', makePng(300, 220, [0x25, 0x63, 0xeb], [0x10, 0xb9, 0x81]));
    inst.writeWsFile('中文 子目录/touch guide.md', [
      '# 触屏与跨平台路径测试',
      '',
      'TOUCH_TAP_PARAGRAPH 轻点本段落在 375px 触屏下应显隐右侧评论加号按钮。',
      '',
      ...Array.from({ length: 18 }, (_, i) => `填充段落 ${i + 1}：提供可纵向滚动的文档高度，用于验证手绘不触发误滚动。`),
    ].join('\n'));

    // 额外在会话消息中写入 Windows 反斜杠 + 大小写盘符路径引用以验证路径识别/展示零崩溃
    const sid = crypto.randomUUID();
    const title = `R347_T27_${uniq()}`;
    inst.seedSession(sid, title, {
      userContent: '跨平台 Windows 路径核对：C:\\Users\\Alice\\中文 子目录\\demo pic.png 与 c:\\users\\alice\\中文 子目录\\demo pic.png',
      replyText: '已记录 Windows 路径兼容对照。',
    });

    // ========== 部分 A：桌面端 280px 窄分屏悬浮工具条紧凑折行不溢出 + 中文空格子目录图片标注 ==========
    const desktopCtx = await browser.newContext({ viewport: { width: 1200, height: 820 } });
    const page = await desktopCtx.newPage();
    const desktopErrors = [];
    page.on('pageerror', (e) => desktopErrors.push(String(e?.message || e)));
    try {
      await prepareApp(page, inst.baseURL, {
        seedStorage: { 'cgui-panel-widths': JSON.stringify({ files: 280 }) },
      });
      await openSeededSession(page, title, { workspaceName: inst.workspaceName });

      await openFilesPanel(page);
      await openFileInExplorer(page, '中文 子目录', 'demo pic.png');
      const panel = rightPanel(page);
      await waitImgDecoded(panel.locator('img').first(), 'T27 中文空格子目录图片');

      // 确认右侧预览面板宽度处于约 280px 窄分屏并打开悬浮工具条
      const pBox = await panel.boundingBox();
      await panel.locator('[data-testid="image-preview-annotate-toggle"]').first().click();
      const toolbar = panel.locator('[data-testid="visual-anno-toolbar"]').first();
      await expect(toolbar).toBeVisible({ timeout: 8_000 });

      const tbBox = await toolbar.boundingBox();
      expect(tbBox, '280px 窄分屏工具条须可见且具合法几何尺寸').not.toBeNull();
      expect(tbBox.x, '280px 窄分屏工具条左边缘不得溢出容器').toBeGreaterThanOrEqual(pBox.x - 2);
      expect(tbBox.x + tbBox.width, `280px 窄分屏工具条右边缘不得溢出容器 (tbRight=${tbBox.x + tbBox.width}, panelRight=${pBox.x + pBox.width})`).toBeLessThanOrEqual(pBox.x + pBox.width + 2);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), '窄分屏不得出现全局横向溢出').toBeLessThanOrEqual(2);

      // 确认工具条内全部可见按钮均未溢出且可交互
      await toolbar.locator('[data-testid="visual-anno-tool-rect"]').first().click();
      await expect(toolbar.locator('[data-testid="visual-anno-tool-rect"]').first()).toHaveAttribute('aria-pressed', 'true');

      const realDeskErr = desktopErrors.filter((m) => !/due to access control checks/i.test(m));
      expect(realDeskErr).toEqual([]);
    } finally {
      await desktopCtx.close();
    }

    // ========== 部分 B：375px 移动端触屏手绘不触发误滚动 + 轻点段落显隐 Markdown 评论 + ==========
    const touchCtx = await browser.newContext({
      viewport: { width: 375, height: 812 },
      hasTouch: true,
      isMobile: true,
    });
    const tPage = await touchCtx.newPage();
    const touchErrors = [];
    tPage.on('pageerror', (e) => touchErrors.push(String(e?.message || e)));
    try {
      await prepareApp(tPage, inst.baseURL);
      await openSeededSession(tPage, title, { workspaceName: inst.workspaceName });

      await openFilesPanel(tPage);
      await openFileInExplorer(tPage, '中文 子目录', 'demo pic.png');
      const mPanel = rightPanel(tPage);
      await waitImgDecoded(mPanel.locator('img').first(), 'T27 375px 触屏图片');

      await mPanel.locator('[data-testid="image-preview-annotate-toggle"]').first().tap();
      const mToolbar = mPanel.locator('[data-testid="visual-anno-toolbar"]').first();
      await expect(mToolbar).toBeVisible({ timeout: 8_000 });

      const mTbBox = await mToolbar.boundingBox();
      expect(mTbBox.x + mTbBox.width, '375px 触屏工具条不得溢出 375px 视口').toBeLessThanOrEqual(377);

      // 激活画笔工具并用触摸指针纵向拖拽绘制 → 必须生成标注且页面滚动位置不漂移
      await mToolbar.locator('[data-testid="visual-anno-tool-brush"]').first().tap();
      const imgEl = mPanel.locator('img').first();
      const imgBox = await imgEl.boundingBox();

      const scrollBefore = await mPanel.evaluate((root) => {
        const sc = [root, ...root.querySelectorAll('*')].filter((e) => e.scrollHeight > e.clientHeight + 20);
        return sc.map((e) => e.scrollTop);
      });

      // 派发真实指针/触摸拖拽序列（touch-action: none 防页面误滚动）
      const overlay = mPanel.locator('[data-testid="visual-anno-overlay"]').first();
      await expect(overlay).toHaveAttribute('data-active-tool', 'brush');
      const touchAction = await overlay.evaluate((el) => getComputedStyle(el).touchAction);
      expect(touchAction, '触屏绘制激活态 overlay 须配置 touch-action: none 防止误滚动').toBe('none');

      await tPage.mouse.move(imgBox.x + 30, imgBox.y + 30);
      await tPage.mouse.down();
      await tPage.mouse.move(imgBox.x + 120, imgBox.y + 110, { steps: 6 });
      await tPage.mouse.up();

      const scrollAfter = await mPanel.evaluate((root) => {
        const sc = [root, ...root.querySelectorAll('*')].filter((e) => e.scrollHeight > e.clientHeight + 20);
        return sc.map((e) => e.scrollTop);
      });
      expect(scrollAfter, '375px 触屏手绘绘制绝不得触发页面误滚动').toEqual(scrollBefore);
      await expect(tPage.locator('[data-testid="composer-context-chip"]').first()).toBeVisible({ timeout: 8_000 });

      // 375px 触屏打开 Markdown 文档并轻点段落 → 显隐右侧评论 + 按钮并可打开评论卡
      await openFileInExplorer(tPage, '中文 子目录', 'touch guide.md');
      const tapPara = mPanel.locator('p').filter({ hasText: 'TOUCH_TAP_PARAGRAPH' }).first();
      await expect(tapPara).toBeVisible({ timeout: 10_000 });
      await tapPara.tap();
      const tapBtn = mPanel.locator('[data-testid="md-block-comment-btn"]:visible').first();
      await expect(tapBtn, '375px 触屏轻点 Markdown 段落须显现评论 + 按钮').toBeVisible({ timeout: 6_000 });
      await tapBtn.tap();
      await expect(mPanel.locator('[data-testid="md-inline-comment-card"]').first()).toBeVisible({ timeout: 6_000 });

      const realTouchErr = touchErrors.filter((m) => !/due to access control checks/i.test(m));
      expect(realTouchErr).toEqual([]);
    } finally {
      await touchCtx.close();
    }
  } finally {
    await inst.stop();
  }
});
