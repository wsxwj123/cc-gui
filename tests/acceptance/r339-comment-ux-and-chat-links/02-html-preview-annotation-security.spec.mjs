// r339 黑盒验收（二）：本地 .html/.htm 渲染预览元素标注与恶意页面防御（T05–T11，精确对应 B05–B11）
// 依据：.devflow/r339-comment-ux-and-chat-links-接口.md（§1.2, B05–B11）
import {
  test,
  expect,
  openSession,
  openFilesPanel,
  openFileInExplorer,
  openArtifactsPanel,
  chatTextarea,
  rightPanel,
  parseCssRgba,
  sampleElementColorAndBox,
} from './helpers/ui.mjs';

async function enableAnnotateMode(scope) {
  const toggle = scope.locator('[data-testid="html-preview-annotate-toggle"]').first();
  await expect(toggle, 'HTML 预览顶栏须提供 [data-testid="html-preview-annotate-toggle"] 开关').toBeVisible({ timeout: 8_000 });
  await expect(toggle, '标注开关文案应包含「标注元素」').toContainText(/标注元素/);
  const pressed = await toggle.getAttribute('aria-pressed');
  if (pressed !== 'true') {
    await toggle.click();
    await expect(toggle, '开启后 aria-pressed 须为 true').toHaveAttribute('aria-pressed', 'true', { timeout: 5_000 });
  }
  return toggle;
}

async function disableAnnotateMode(scope) {
  const toggle = scope.locator('[data-testid="html-preview-annotate-toggle"]').first();
  await expect(toggle).toBeVisible({ timeout: 8_000 });
  const pressed = await toggle.getAttribute('aria-pressed');
  if (pressed !== 'false') {
    await toggle.click();
    await expect(toggle, '关闭后 aria-pressed 须为 false').toHaveAttribute('aria-pressed', 'false', { timeout: 5_000 });
  }
  return toggle;
}

async function assertStrictIframeSandbox(iframe, label) {
  await expect(iframe, `${label}: 预览 iframe 须挂载可见`).toBeVisible({ timeout: 10_000 });
  const sandbox = await iframe.getAttribute('sandbox');
  expect(sandbox, `${label}: 预览 iframe 必须配置非空 sandbox 属性`).toBeTruthy();
  expect(sandbox, `${label}: sandbox 绝不得包含 allow-same-origin（实测 sandbox="${sandbox}"）`).not.toMatch(/\ballow-same-origin\b/i);
  expect(sandbox, `${label}: sandbox 不得包含 allow-top-navigation`).not.toMatch(/\ballow-top-navigation\b/i);
  return sandbox;
}

async function locateHoverPlusButton(scope, frame) {
  const inFrame = frame.locator('[data-testid="html-annotate-plus"], button[aria-label*="评论"], button[aria-label*="标注"], button:has-text("+")').first();
  if (await inFrame.isVisible().catch(() => false)) return inFrame;
  const inScope = scope.locator('[data-testid="html-annotate-plus"], button[aria-label*="评论"], button[aria-label*="标注"]').filter({ hasText: /^\+$/ }).first();
  if (await inScope.isVisible().catch(() => false)) return inScope;
  return inFrame;
}

// 兼容宿主叠加层与 iframe 内渲染的 #N 徽标可见性断言（Playwright 禁止在 .or() 复合定位器中嵌套 FrameLocator，故通过 poll 分别探测）
async function expectAnnotateBadgeVisible(scope, frameLocator, { scopeText, message, timeout = 6_000 }) {
  const inScope = scope.locator('[data-testid="html-annotate-badge"]').filter({ hasText: scopeText }).first();
  let matched = null;
  await expect.poll(async () => {
    if (await inScope.isVisible().catch(() => false)) {
      matched = inScope;
      return 'visible';
    }
    if (await frameLocator.isVisible().catch(() => false)) {
      matched = frameLocator;
      return 'visible';
    }
    return 'hidden';
  }, { message, timeout }).toBe('visible');
  await expect(matched, message).toBeVisible({ timeout: 1_000 });
}

async function openCommentOnHtmlElement(page, scope, frame, selector, { position } = {}) {
  const el = frame.locator(selector).first();
  await expect(el, `HTML 预览内元素 ${selector} 须可见`).toBeVisible({ timeout: 10_000 });
  await el.scrollIntoViewIfNeeded();
  const actionOpts = position ? { position } : undefined;
  await el.hover(actionOpts);
  await page.waitForTimeout(160);
  const plus = await locateHoverPlusButton(scope, frame);
  if (await plus.isVisible().catch(() => false)) {
    await plus.click();
  } else {
    await el.click(actionOpts);
  }
  const input = page.locator('[data-testid="inline-comment-input"]').first();
  await expect(input, `点击 ${selector} 或其 + 按钮后须弹出统一行内评论框 [data-testid="inline-comment-input"]`).toBeVisible({ timeout: 8_000 });
  return input;
}

test('T05 [B05] 本地 .html / .htm、停靠大图预览与产物抽屉 HTML 预览严格保持沙箱隔离（绝无 allow-same-origin）', async ({ page }) => {
  await page.route('https://slow.r339.invalid/**', (r) => r.abort());
  await openSession(page, 'R339_SESSION_MAIN');

  // 1) 文件浏览器打开 landing-preview.html
  await openFilesPanel(page);
  await openFileInExplorer(page, null, 'landing-preview.html');
  const panel = rightPanel(page);
  const htmlIframe = panel.locator('iframe').first();
  await assertStrictIframeSandbox(htmlIframe, '文件浏览器 .html 预览');
  await expect(panel.frameLocator('iframe').first().locator('#lp-title')).toContainText('R339_LANDING_HERO_TITLE', { timeout: 10_000 });

  // 2) 停靠本地 HTML 到右侧大图预览（artifact-dock）同样绝无 allow-same-origin
  const dockBtn = panel.getByRole('button', { name: /停靠|右侧预览|放大预览/ }).first();
  if (await dockBtn.isVisible().catch(() => false)) {
    await dockBtn.click();
    const dock = page.locator('[data-cgui="artifact-dock"]').first();
    await expect(dock, '点击停靠后应打开右侧大图预览').toBeVisible({ timeout: 8_000 });
    await assertStrictIframeSandbox(dock.locator('iframe').first(), '停靠大图 HTML 预览');
    const closeDock = dock.getByRole('button', { name: /关闭|收起/ }).first();
    if (await closeDock.isVisible().catch(() => false)) await closeDock.click();
  }

  // 3) 文件浏览器打开 .htm 扩展名文件
  await openFilesPanel(page);
  await openFileInExplorer(page, null, 'landing-preview.htm');
  await assertStrictIframeSandbox(rightPanel(page).locator('iframe').first(), '文件浏览器 .htm 预览');
  await expect(rightPanel(page).frameLocator('iframe').first().locator('#htm-title')).toContainText('R339_HTM_EXT_PREVIEW', { timeout: 10_000 });

  // 4) 产物抽屉打开 HTML 产物 artifact-page.html：严格沙箱 + 离线 CSP（零外网请求由全局夹具兜底）
  const artPanel = await openArtifactsPanel(page);
  await artPanel.getByText('artifact-page.html', { exact: false }).first().click();
  const artIframe = artPanel.locator('iframe').first();
  const artSandbox = await assertStrictIframeSandbox(artIframe, '产物抽屉 HTML 预览');
  expect(artSandbox, '产物抽屉 HTML 沙箱不得开放 allow-popups-to-escape-sandbox').not.toMatch(/allow-popups-to-escape-sandbox/i);
  await expect(artPanel.frameLocator('iframe').first().locator('#art-html-title')).toContainText('R339_ARTIFACT_HTML_TITLE', { timeout: 10_000 });
});

test('T06 [B06] 慢速外链不阻塞首屏标注、悬停高亮与 24×24px + 按钮、拦截原交互且关闭即恢复不重载', async ({ page }) => {
  // 模拟慢速外链资源挂起 8 秒（不搭假服务、不发真实外网请求）
  const slowHolders = [];
  await page.route('https://slow.r339.invalid/**', async (route) => {
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 8_000);
      slowHolders.push(() => { clearTimeout(t); resolve(); });
    });
    await route.abort().catch(() => {});
  });

  try {
    await openSession(page, 'R339_SESSION_MAIN');
    await openFilesPanel(page);
    await openFileInExplorer(page, null, 'landing-preview.html');

    const panel = rightPanel(page);
    const frame = panel.frameLocator('iframe').first();
    await expect(frame.locator('#lp-action-btn')).toBeVisible({ timeout: 10_000 });

    // 记录关闭前页面实例标识，验证切换标注模式不重载页面
    const instanceIdBefore = await frame.locator('body').getAttribute('data-r339-inst');
    expect(instanceIdBefore, '测试页面须挂载实例标识').toBeTruthy();

    // 在慢资源远未结束前（< 2.5s）立即开启「标注元素」并悬停按钮与 SVG
    await enableAnnotateMode(panel);

    const actionBtn = frame.locator('#lp-action-btn');
    await actionBtn.hover();
    await page.waitForTimeout(200);

    // 验证出现高亮提示（含元素标签 + 尺寸 \d+×\d+）以及 24×24px 主题实底圆角 + 按钮
    const plusBtn = await locateHoverPlusButton(panel, frame);
    await expect(plusBtn, '开启标注悬停元素后须立即出现 24×24px + 按钮（不得被慢资源阻塞）').toBeVisible({ timeout: 3_000 });
    const plusBox = await plusBtn.boundingBox();
    expect(plusBox).not.toBeNull();
    expect(Math.abs(plusBox.width - 24), `悬停 + 按钮宽应为 24px（±1.5px），实测 ${plusBox.width}px`).toBeLessThanOrEqual(1.5);
    expect(Math.abs(plusBox.height - 24), `悬停 + 按钮高应为 24px（±1.5px），实测 ${plusBox.height}px`).toBeLessThanOrEqual(1.5);
    const plusStyle = await sampleElementColorAndBox(plusBtn);
    expect(parseCssRgba(plusStyle.bg).a, `悬停 + 按钮须为主题实底，实测 ${plusStyle.bg}`).toBeGreaterThanOrEqual(0.8);
    expect(plusStyle.borderRadius, '悬停 + 按钮须带圆角').toBeGreaterThan(0);

    // 检查高亮标签与尺寸提示（在 iframe 内或宿主叠加层内）
    const overlayText = `${await frame.locator('body').innerText().catch(() => '')}\n${await panel.innerText().catch(() => '')}`;
    expect(overlayText, '悬停标注须展示元素尺寸提示（如 120×34）').toMatch(/\d+\s*[×x]\s*\d+/);

    // 悬停 SVG 图形同样可触发标注提示与 + 按钮
    await frame.locator('#lp-svg-rect').hover();
    await page.waitForTimeout(160);
    await expect(await locateHoverPlusButton(panel, frame), '悬停 SVG 元素须同样出现 + 按钮').toBeVisible({ timeout: 3_000 });

    // 标注开启态下：点击链接、计数按钮与表单提交按钮均阻断原页面行为并弹出评论框
    await frame.locator('#lp-link').click();
    const input = page.locator('[data-testid="inline-comment-input"]').first();
    await expect(input, '标注态直接点击链接须拦截跳转并弹出原地评论框').toBeVisible({ timeout: 6_000 });
    await expect(frame.locator('#lp-hash-state'), '标注态点击链接不得触发页面 hash 跳转').toHaveText('no-jump');
    await input.press('Escape');
    await expect(input).toBeHidden();

    await actionBtn.click();
    await expect(input, '标注态直接点击业务按钮须拦截点击并弹出评论框').toBeVisible({ timeout: 6_000 });
    await expect(frame.locator('#lp-click-count'), '标注态点击按钮不得触发原业务计数').toHaveText('0');
    await input.press('Escape');
    await expect(input).toBeHidden();

    await frame.locator('#lp-submit-btn').click();
    await expect(input, '标注态点击表单提交按钮须阻断提交并弹出评论框').toBeVisible({ timeout: 6_000 });
    await expect(frame.locator('#lp-submit-count'), '标注态点击提交按钮不得触发原表单 submit').toHaveText('0');
    await input.press('Escape');
    await expect(input).toBeHidden();

    // 点击 + 按钮同样弹出原地评论框
    await actionBtn.hover();
    await page.waitForTimeout(150);
    await (await locateHoverPlusButton(panel, frame)).click();
    await expect(input, '点击 24×24px + 按钮须弹出原地评论框').toBeVisible({ timeout: 6_000 });
    await input.press('Escape');
    await expect(input).toBeHidden();

    // 关闭「标注元素」：页面不重载，原生交互立即恢复
    await disableAnnotateMode(panel);
    expect(await frame.locator('body').getAttribute('data-r339-inst'), '关闭标注模式绝不得重载预览页面').toBe(instanceIdBefore);

    await actionBtn.click();
    await expect(frame.locator('#lp-click-count'), '关闭标注后原生按钮点击须立即恢复生效').toHaveText('1', { timeout: 5_000 });
    await frame.locator('#lp-submit-btn').click();
    await expect(frame.locator('#lp-submit-count'), '关闭标注后原生表单提交须立即恢复生效').toHaveText('1', { timeout: 5_000 });
  } finally {
    for (const release of slowHolders) release();
  }
});

test('T07 [B07] 单条直填、代码行与 HTML 元素跨类型攒批、停靠大图队列与 #N 徽标同步且绝不自动发送', async ({ page }) => {
  await page.route('https://slow.r339.invalid/**', (r) => r.abort());
  await openSession(page, 'R339_SESSION_MAIN');
  const initialUserBubbles = await page.locator('.chat-user-bubble').count();

  // 1) 先在代码文件 src/sample.js 第 2 行加 1 条行评论
  await openFilesPanel(page);
  await openFileInExplorer(page, 'src', 'sample.js');
  const line2 = rightPanel(page).locator('[data-comment-line="2"]').first();
  await line2.hover();
  await line2.locator('[data-testid="code-line-comment-btn"]').first().click();
  const input = page.locator('[data-testid="inline-comment-input"]').first();
  await expect(input).toBeVisible();
  await input.fill('B07_代码行第一条批注');
  await input.press('Enter');
  await expect(input).toBeHidden();
  await expect(page.locator('[data-testid="inline-comments-summary"]').first()).toContainText(/1\s*条评论/);

  // 2) 打开本地 landing-preview.html，开启「标注元素」，对 #lp-title 加入批注
  await openFileInExplorer(page, null, 'landing-preview.html');
  const panel = rightPanel(page);
  await enableAnnotateMode(panel);
  const frame = panel.frameLocator('iframe').first();

  await openCommentOnHtmlElement(page, panel, frame, '#lp-title');
  await input.fill('B07_HTML标题第二条批注');
  await input.press('Enter');
  await expect(input).toBeHidden();

  const summary = page.locator('[data-testid="inline-comments-summary"]').first();
  await expect(summary, '跨类型攒批后汇总栏须显示 2 条评论').toContainText(/2\s*条评论/);
  await expectAnnotateBadgeVisible(panel, frame.getByText(/#\d+/).first(), {
    scopeText: /^#\d+$/,
    message: '预览页面对应元素上须显示 #N 序号徽标',
    timeout: 6_000,
  });

  // 3) 停靠本地 HTML 到右侧大图预览 -> 与来源视图共享同一评论队列与 #N 徽标
  const dockBtn = panel.getByRole('button', { name: /停靠|右侧预览|放大预览/ }).first();
  await expect(dockBtn, '本地 HTML 文件预览须提供停靠大图预览入口').toBeVisible({ timeout: 8_000 });
  await dockBtn.click();

  const dock = page.locator('[data-cgui="artifact-dock"]').first();
  await expect(dock, '停靠大图预览面板须展开可见').toBeVisible({ timeout: 8_000 });
  await expect(dock.locator('[data-testid="inline-comments-summary"]').first().or(summary), '停靠视图须同步显示 2 条评论').toContainText(/2\s*条评论/);
  const dockFrame = dock.frameLocator('iframe').first();
  await expectAnnotateBadgeVisible(dock, dockFrame.getByText(/#\d+/).first(), {
    scopeText: /^#\d+$/,
    message: '停靠大图预览页面内须同步显示 #N 徽标',
    timeout: 8_000,
  });

  // 4) 在停靠视图开启标注并对 #lp-action-btn 选择「直接填入」-> 单条追加至聊天框且不污染 2 条攒批
  await enableAnnotateMode(dock);
  await openCommentOnHtmlElement(page, dock, dockFrame, '#lp-action-btn');
  await input.fill('B07_停靠单条直填按钮');
  await page.getByRole('button', { name: /直接填入/ }).first().click();
  await expect(input).toBeHidden();

  const ta = chatTextarea(page);
  await expect(ta, '单条直填须立即进入聚焦聊天输入框').toHaveValue(/B07_停靠单条直填按钮/);
  await expect(dock.locator('[data-testid="inline-comments-summary"]').first().or(summary)).toContainText(/2\s*条评论/);
  expect(await page.locator('.chat-user-bubble').count(), '单条直填绝不得自动发送').toBe(initialUserBubbles);

  // 5) 清空聊天输入框，点击汇总栏「回填到输入框」-> 一键打包代码行 + HTML 元素评论
  await ta.fill('');
  await dock.getByRole('button', { name: /回填到输入框/ }).first()
    .or(page.getByRole('button', { name: /回填到输入框/ }).first())
    .click();

  const packed = await ta.inputValue();
  expect(packed, '一键回填须包含代码行评论').toContain('B07_代码行第一条批注');
  expect(packed, '一键回填须包含代码文件名').toContain('sample.js');
  expect(packed, '一键回填须包含 HTML 元素评论').toContain('B07_HTML标题第二条批注');
  expect(packed, '一键回填须包含 HTML 文件或元素标识').toMatch(/landing-preview\.html|lp-title|R339_LANDING_HERO_TITLE/);
  expect(await page.locator('.chat-user-bubble').count(), '打包回填到输入框绝不得自动发送消息').toBe(initialUserBubbles);
});

test('T08 [B08] 产物抽屉 HTML 预览同套元素标注：提交批注、#1 徽标、展开查看、回填与删除', async ({ page }) => {
  await openSession(page, 'R339_SESSION_MAIN');
  const initialUserBubbles = await page.locator('.chat-user-bubble').count();

  const artPanel = await openArtifactsPanel(page);
  await artPanel.getByText('artifact-page.html', { exact: false }).first().click();

  await enableAnnotateMode(artPanel);
  const frame = artPanel.frameLocator('iframe').first();
  const input = await openCommentOnHtmlElement(page, artPanel, frame, '#art-html-title');
  await input.fill('B08_产物抽屉HTML标题批注');
  await input.press('Enter');
  await expect(input).toBeHidden();

  const summary = artPanel.locator('[data-testid="inline-comments-summary"]').first()
    .or(page.locator('[data-testid="inline-comments-summary"]').first());
  await expect(summary, '产物评论汇总栏须显示 1 条评论').toContainText(/1\s*条评论/);
  await expectAnnotateBadgeVisible(artPanel, frame.getByText('#1', { exact: true }).first(), {
    scopeText: /^#1$/,
    message: '产物预览元素上须显示 #1 徽标',
    timeout: 6_000,
  });

  // 展开查看批注文案
  if (!(await artPanel.getByText('B08_产物抽屉HTML标题批注').isVisible().catch(() => false))) {
    await summary.click();
  }
  await expect(page.getByText('B08_产物抽屉HTML标题批注').first()).toBeVisible({ timeout: 6_000 });

  // 回填至聊天输入框
  const ta = chatTextarea(page);
  await ta.fill('');
  await page.getByRole('button', { name: /回填到输入框/ }).first().click();
  await expect(ta).toHaveValue(/B08_产物抽屉HTML标题批注/);
  expect(await page.locator('.chat-user-bubble').count(), '产物回填绝不得自动发送').toBe(initialUserBubbles);

  // 删除或清空该批注后，产物面板与评论汇总栏归零且汇总栏隐藏（不误清空聊天输入框中已回填的草稿）
  const delBtn = artPanel.getByRole('button', { name: /删除|清空评论|清空/ }).first()
    .or(page.getByRole('button', { name: /清空评论|清空/ }).first());
  if (await delBtn.isVisible().catch(() => false)) {
    await delBtn.click();
    await expect(artPanel.getByText('B08_产物抽屉HTML标题批注'), '清空后产物抽屉中不应残留该批注').toHaveCount(0);
    await expect(
      page.locator('[data-testid="inline-comments-summary"]').getByText('B08_产物抽屉HTML标题批注'),
      '清空后评论汇总栏中不应残留该批注',
    ).toHaveCount(0);
    await expect(
      page.locator('[data-testid="inline-comments-summary"]:visible'),
      '清空全部批注后评论汇总栏 [data-testid="inline-comments-summary"] 须隐藏或消失',
    ).toHaveCount(0, { timeout: 6_000 });
    await expect(ta, '清空产物批注队列不应清空已回填的聊天输入框草稿').toHaveValue(/B08_产物抽屉HTML标题批注/);
  }
});

test('T09 [B09] 恶意 HTML 特殊注释提前闭合、前置抢跑脚本与全套原型/正则/NodeList/DOMRect/Symbol.hasInstance 污染免疫', async ({ page }) => {
  await openSession(page, 'R339_SESSION_MAIN');
  await openFilesPanel(page);
  await openFileInExplorer(page, null, 'malicious-proto.html');

  const panel = rightPanel(page);
  const frame = panel.frameLocator('iframe').first();
  await expect(frame.locator('#proto-target'), '恶意污染测试页主体按钮须正常渲染').toBeVisible({ timeout: 10_000 });

  // 确认恶意页面的原型污染抢跑脚本确实已执行，避免假绿
  const poisoned = await frame.locator('body').evaluate(() => Boolean(window.__r339ProtoPoisoned));
  expect(poisoned, '前置校验：恶意 HTML 污染脚本须已执行').toBe(true);

  await enableAnnotateMode(panel);
  const input = await openCommentOnHtmlElement(page, panel, frame, '#proto-target');
  await input.fill('B09_原型污染免疫验证评语');
  await page.getByRole('button', { name: /直接填入/ }).first().click();
  await expect(input).toBeHidden();

  const filled = await chatTextarea(page).inputValue();
  expect(filled, '回填须包含用户输入评语').toContain('B09_原型污染免疫验证评语');
  expect(filled, '回填须包含真实目标元素文本或标识').toMatch(/原型污染免疫目标按钮|proto-target/);
  expect(filled, '回填绝不得混入被污染的伪造 slice/attr 载荷').not.toContain('POLLUTED_SLICE');
  expect(filled, '回填绝不得混入被污染的伪造 getAttribute 载荷').not.toContain('POLLUTED_ATTR');
});

test('T10 [B10] 恶意 HTML 伪造 postMessage、脚本合成点击与异常导航跳转不可逆切断通信', async ({ page }) => {
  await openSession(page, 'R339_SESSION_MAIN');
  await openFilesPanel(page);
  await openFileInExplorer(page, null, 'malicious-forge.html');

  const panel = rightPanel(page);
  const frame = panel.frameLocator('iframe').first();
  await expect(frame.locator('#forge-btn')).toBeVisible({ timeout: 10_000 });

  // 1) 未开启标注态：页面自动发出的伪造消息与合成 click 全部被宿主忽略
  await page.waitForTimeout(450);
  await expect(page.locator('[data-testid="inline-comment-input"]'), '未开标注态伪造消息与合成点击绝不得弹评论框').toHaveCount(0);

  // 2) 开启标注态后再主动触发伪造消息与合成点击：同样全部忽略
  await enableAnnotateMode(panel);
  await frame.locator('body').evaluate(() => {
    try { window.__r339SendForged && window.__r339SendForged(); } catch { /* ignore */ }
    try {
      const b = document.getElementById('forge-btn');
      if (b) b.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    } catch { /* ignore */ }
  });
  await page.waitForTimeout(350);
  await expect(page.locator('[data-testid="inline-comment-input"]'), '标注态下伪造 postMessage 与合成点击绝不得弹出评论框').toHaveCount(0);

  // 3) 触发异常动态导航跳转 -> 宿主立即不可逆切断通信，后续伪造重连或任何点击均不再响应
  await frame.locator('body').evaluate(() => {
    try { location.assign('about:blank'); } catch { /* ignore */ }
  });
  await page.waitForTimeout(400);

  // 尝试由宿主侧再次切开关/重连或在跳转后的空白页尝试触发消息，均不可逆切断
  await frame.locator('body').evaluate(() => {
    try {
      window.parent.postMessage({ type: 'cgui-html-annotate-ready', reconnect: true }, '*');
      window.parent.postMessage({ type: 'cgui-html-annotate-select', selector: '#after-nav', text: 'FORGED_AFTER_NAV' }, '*');
    } catch { /* ignore */ }
  }).catch(() => {});
  await page.waitForTimeout(300);
  await expect(page.locator('[data-testid="inline-comment-input"]'), '异常导航后绝不得响应伪造重连或弹出评论框').toHaveCount(0);

  // 4) 解析期/首载异常导航 HTML 同样被不可逆隔离，无报错、不弹框
  await openFileInExplorer(page, null, 'malicious-nav-parse.html');
  await page.waitForTimeout(400);
  const toggle = panel.locator('[data-testid="html-preview-annotate-toggle"]').first();
  if (await toggle.isVisible().catch(() => false)) {
    const pressed = await toggle.getAttribute('aria-pressed');
    if (pressed !== 'true') await toggle.click().catch(() => {});
    await page.waitForTimeout(250);
  }
  await expect(page.locator('[data-testid="inline-comment-input"]'), '解析期异常跳转后绝不得弹出任何评论框').toHaveCount(0);
});

test('T11 [B11] 恶意 HTML 防 XSS、非白名单自定义属性/超长 data: 过滤、敏感输入含特殊字符与占位符防套娃、只读保留与多层可编辑子节点脱敏', async ({ page }) => {
  await openSession(page, 'R339_SESSION_MAIN');
  await openFilesPanel(page);
  await openFileInExplorer(page, null, 'malicious-xss.html');

  const panel = rightPanel(page);
  const frame = panel.frameLocator('iframe').first();
  await expect(frame.locator('#xss-node')).toBeVisible({ timeout: 10_000 });
  await enableAnnotateMode(panel);

  const ta = chatTextarea(page);

  // 1) 含 <img onerror=alert(1)> 文本、自定义令牌属性、带前导空白超长 data: 的节点
  await ta.fill('');
  const input1 = await openCommentOnHtmlElement(page, panel, frame, '#xss-node');
  await input1.fill('B11_XSS与非白名单属性检查');
  await page.getByRole('button', { name: /直接填入/ }).first().click();
  await expect(input1).toBeHidden();

  const out1 = await ta.inputValue();
  expect(out1, '自定义非白名单属性 data-secret-token 不得泄露').not.toContain('SECRET_CUSTOM_ATTR_9988');
  expect(out1, '带前导空白的超长 data: URI 不得完整泄露').not.toMatch(/data:image\/png;base64,A{150,}/);
  expect(out1).toContain('B11_XSS与非白名单属性检查');

  // 2) 混合敏感表单（特殊字符密码、恰为 "敏感输入" 的密码防套娃、大小写混合敏感属性 + 显式只读子块）
  // 精准悬停/点击在 #mixed-form 自身 10px padding 边框内边距区域，避免几何中心命中内部 <input> 而漏掉外层容器及 #ro-safe
  await ta.fill('');
  const input2 = await openCommentOnHtmlElement(page, panel, frame, '#mixed-form', { position: { x: 4, y: 4 } });
  await input2.fill('B11_敏感表单与只读子块检查');
  await page.getByRole('button', { name: /直接填入/ }).first().click();
  await expect(input2).toBeHidden();

  const out2 = await ta.inputValue();
  expect(out2, '含特殊字符的密码框明文绝不得泄露').not.toContain('SECRET_123');
  expect(out2, 'AUTOCOMPLETE="CC-NUMBER" 大小写不敏感敏感输入绝不得泄露').not.toContain('4111-SECRET-CARD-9999');
  expect(out2, 'NAME="Api_Token_Key" 敏感输入绝不得泄露').not.toContain('sk-live-TOKEN-SECRET-777');
  expect(out2, '敏感字段须统一脱敏替换为 [已隐藏敏感输入]').toContain('[已隐藏敏感输入]');
  expect(out2, '值为"敏感输入"的密码框不得引发占位符套娃破坏（不得出现嵌套 [已隐藏[已隐藏敏感输入]]）').not.toContain('[已隐藏[已隐藏');
  expect(out2, '显式只读不可编辑区域内容不得被误脱敏').toContain('只读可见普通文案_RO_OK');

  // 3) 直接点击多层嵌套敏感可编辑区域内部 <span> 子节点 -> 同样彻底脱敏
  await ta.fill('');
  const input3 = await openCommentOnHtmlElement(page, panel, frame, '#nested-secret-span');
  await input3.fill('B11_多层嵌套可编辑敏感子节点检查');
  await page.getByRole('button', { name: /直接填入/ }).first().click();
  await expect(input3).toBeHidden();

  const out3 = await ta.inputValue();
  expect(out3, '多层嵌套敏感可编辑子节点明文绝不得泄露').not.toContain('TOP_SECRET_NESTED_VALUE_42');
  expect(out3, '多层嵌套敏感可编辑子节点须替换为 [已隐藏敏感输入]').toContain('[已隐藏敏感输入]');

  // 4) 超体积节点标注 -> 安全截断/丢弃不卡死
  await ta.fill('');
  await frame.locator('#huge-payload-node').click();
  await page.waitForTimeout(300);
  const input4 = page.locator('[data-testid="inline-comment-input"]').first();
  if (await input4.isVisible().catch(() => false)) {
    await input4.fill('B11_超大节点截断检查');
    await page.getByRole('button', { name: /直接填入/ }).first().click();
    const out4 = await ta.inputValue();
    expect(out4.length, '超大节点回填文本须有硬长度裁剪保护，不得无界膨胀').toBeLessThanOrEqual(12_000);
  }
});
