// r339 黑盒验收（三）：AI 回复正文本地文件链接、跨平台路径与 /api/files/read within 安全门禁（T12–T19，精确对应 B12–B19）
// 依据：.devflow/r339-comment-ux-and-chat-links-接口.md（§1.3, §1.4, §2, B12–B19）
import path from 'node:path';
import {
  test,
  expect,
  getManifest,
  rawFetch,
  openSession,
  switchSession,
  rightPanel,
  parseCssRgba,
  sampleElementColorAndBox,
} from './helpers/ui.mjs';

function localLinkByText(page, text) {
  return page.locator('[data-link-kind="local-file"]').filter({ hasText: text }).first();
}

function anyMsgLinkByText(page, text) {
  return page.locator('[data-cgui="message-list"] a, .markdown-content a, [data-link-kind="local-file"]').filter({ hasText: text }).first();
}

async function expectFileReadErr(method, query, expectedStatus, expectedCode, label) {
  const res = await rawFetch(method, `/api/files/read?${query}`);
  expect(res.status, `${label} (${method}): HTTP 状态码应为 ${expectedStatus}，实际 ${res.status} (${res.text.slice(0, 180)})`).toBe(expectedStatus);
  expect(
    res.headers['x-cgui-error-code'],
    `${label} (${method}): 响应头 X-CGUI-Error-Code 应为 ${expectedCode}，实际 ${res.headers['x-cgui-error-code']}`,
  ).toBe(expectedCode);
  if (method === 'GET') {
    expect(res.json?.ok, `${label} (GET): JSON ok 应为 false`).toBe(false);
    expect(res.json?.code, `${label} (GET): JSON code 应为 ${expectedCode}`).toBe(expectedCode);
  } else {
    expect(res.text.length, `${label} (HEAD): 响应体应为空`).toBe(0);
  }
  return res;
}

test('T12 [B12] 本地文件链接「风格1·无底原生微标」纯 inline 折行、零脏字符复制、主题联动、跨项目切根与他项目锁定保护', async ({ page }) => {
  await page.route('https://slow.r339.invalid/**', (r) => r.abort());
  await openSession(page, 'R339_SESSION_MAIN');

  const previewLink = localLinkByText(page, 'preview.html');
  const sampleLink = localLinkByText(page, 'sample.js');
  const longLink = localLinkByText(page, '长路径本地文件链接用于测试纯行内折行不整行留白体验');

  await expect(previewLink, '合法本地文件链接须标注公开锚点 [data-link-kind="local-file"]').toBeVisible({ timeout: 10_000 });
  await expect(sampleLink).toBeVisible();
  await expect(longLink).toBeVisible();

  // 1) 纯 inline 折行 + 默认无底无框
  const style1 = await sampleElementColorAndBox(sampleLink);
  expect(style1.display, '本地文件链接须为纯 inline 以支持长路径流式折行').toBe('inline');
  expect(parseCssRgba(style1.bg).a, `默认无底，背景透明度应为 0，实测 ${style1.bg}`).toBeLessThanOrEqual(0.02);
  expect(style1.borderTopWidth, '默认无框，borderTopWidth 应为 0').toBe(0);
  expect(style1.borderLeftWidth, '默认无框，borderLeftWidth 应为 0').toBe(0);

  // 与普通行内代码及纯文本清晰区分
  const inlineCode = page.locator('.markdown-content code').filter({ hasText: 'inline-code-ref' }).first();
  await expect(inlineCode).toBeVisible();
  const codeStyle = await sampleElementColorAndBox(inlineCode);
  expect(
    style1.color !== codeStyle.color || parseCssRgba(codeStyle.bg).a > 0.02,
    '本地文件链接样式须明显区别于普通行内代码',
  ).toBe(true);

  // 2) 划选复制正文纯文本：剪贴板与选区绝不混入微标缩写（如 HTML / JS / MD）或脏字符
  const paraWithLinks = sampleLink.locator('xpath=ancestor::li[1] | ancestor::p[1]').first();
  const copiedText = await paraWithLinks.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    const selected = sel.toString();
    sel.removeAllRanges();
    return selected;
  });
  expect(copiedText).toContain('preview.html');
  expect(copiedText).toContain('sample.js');
  expect(copiedText, '划选纯文本绝不得混入格式缩写脏字符（如 HTML preview.html / JS sample.js）').not.toMatch(/\b(HTML|JS|MD|CSS|JSON)\s*(preview\.html|sample\.js|guide\.md)/);

  // 3) 切换主题配色后，本地文件链接文字颜色随主题联动更新
  const themeBtn = page.locator('[data-cgui="theme-btn"]').first();
  if (await themeBtn.isVisible().catch(() => false)) {
    const colorBefore = style1.color;
    await themeBtn.click();
    const pop = page.locator('[role="tablist"]', { hasText: '配色' }).locator('..');
    if (await pop.isVisible({ timeout: 4_000 }).catch(() => false)) {
      await pop.getByRole('tab', { name: '配色', exact: true }).click();
      const altTheme = pop.getByRole('button', { name: /炭橘|青碧|Dracula|深色/ }).first();
      if (await altTheme.isVisible().catch(() => false)) {
        await altTheme.click();
        await page.waitForTimeout(160);
      }
      await themeBtn.click();
      const colorAfter = (await sampleElementColorAndBox(sampleLink)).color;
      expect(colorAfter, '切换主题后本地文件链接文字色应随当前主题配色联动变化').not.toBe(colorBefore);
    }
  }

  // 4) 点击 [preview.html](./landing-preview.html) -> 自动打开右侧文件面板、定位并预览该文件
  await previewLink.click();
  const panel = rightPanel(page);
  await expect(panel, '点击本地文件链接后须自动打开右侧文件面板').toBeVisible({ timeout: 10_000 });
  await expect(panel.frameLocator('iframe').first().locator('#lp-title'), '应自动打开并预览 landing-preview.html').toContainText('R339_LANDING_HERO_TITLE', { timeout: 10_000 });

  // 5) 未锁定态切换至第二工作区会话点击 beta.js -> 自动切根至 ws-beta 并打开 beta.js
  await switchSession(page, 'R339_SESSION_BETA', 'ws-beta');
  const betaLink = localLinkByText(page, 'beta.js');
  await expect(betaLink).toBeVisible({ timeout: 8_000 });
  await betaLink.click();
  await expect(panel, '未锁定态跨项目点击链接须自动切根并预览 beta.js').toContainText('WS_BETA_ONLY', { timeout: 10_000 });

  // 6) 锁定文件面板至当前项目 ws-beta 后，切回 ws-repo 会话点击 sample.js -> 保持锁定不破坏且给出解锁提示
  const lockBtn = panel.getByRole('button', { name: /锁定当前项目|锁定项目/ }).first();
  await expect(lockBtn, '右侧文件面板须提供锁定当前项目按钮').toBeVisible({ timeout: 8_000 });
  await lockBtn.click();
  await page.waitForTimeout(150);

  await switchSession(page, 'R339_SESSION_MAIN', 'ws-repo');
  await localLinkByText(page, 'sample.js').click();
  const notice = page.locator('[data-testid="chat-link-notice"]').first();
  await expect(notice, '右侧面板锁定他项目时须展示非阻塞提示引导解锁').toBeVisible({ timeout: 6_000 });
  await expect(notice).toContainText(/锁定|解锁/);
  await expect(panel, '他项目锁定态不得被静默破坏或替换为 sample.js').toContainText('WS_BETA_ONLY');
});

test('T13 [B13] 带 #L 单行与 #L10-L20 范围行号自动滚动并高亮目标行', async ({ page }) => {
  await openSession(page, 'R339_SESSION_MAIN');

  // 1) 单行 #L12
  const singleLink = localLinkByText(page, 'sample第12行');
  await expect(singleLink).toBeVisible({ timeout: 10_000 });
  await singleLink.click();

  const panel = rightPanel(page);
  await expect(panel).toBeVisible({ timeout: 10_000 });
  const line12 = panel.locator('[data-comment-line="12"]').first();
  await expect(line12, '点击 #L12 后须打开 sample.js 并定位第 12 行').toBeVisible({ timeout: 10_000 });
  await expect(line12).toContainText('LINE_12_TARGET');

  await expect.poll(
    () => panel.evaluate(() => {
      const l12 = document.querySelector('[data-comment-line="12"]');
      const l1 = document.querySelector('[data-comment-line="1"]');
      if (!l12 || !l1) return false;
      const bg12 = getComputedStyle(l12).backgroundColor;
      const bg1 = getComputedStyle(l1).backgroundColor;
      const cls = `${l12.className} ${l12.getAttribute('data-highlighted') || ''} ${l12.getAttribute('data-target-line') || ''}`;
      return bg12 !== bg1 || /highlight|target|focus|jump|active/i.test(cls);
    }),
    { message: '第 12 行须呈现主题色定位高亮', timeout: 6_000 },
  ).toBe(true);

  // 2) file:// 范围 #L10-L20
  const rangeLink = localLinkByText(page, 'sample范围10到20');
  await expect(rangeLink).toBeVisible();
  await rangeLink.click();

  const line10 = panel.locator('[data-comment-line="10"]').first();
  const line20 = panel.locator('[data-comment-line="20"]').first();
  await expect(line10).toBeVisible({ timeout: 8_000 });
  await expect(line20).toBeVisible({ timeout: 8_000 });

  await expect.poll(
    () => panel.evaluate(() => {
      const l1 = document.querySelector('[data-comment-line="1"]');
      const bg1 = l1 ? getComputedStyle(l1).backgroundColor : '';
      let cnt = 0;
      for (let n = 10; n <= 20; n += 1) {
        const el = document.querySelector(`[data-comment-line="${n}"]`);
        if (!el) continue;
        const bg = getComputedStyle(el).backgroundColor;
        const cls = `${el.className} ${el.getAttribute('data-highlighted') || ''} ${el.getAttribute('data-target-line') || ''}`;
        if (bg !== bg1 || /highlight|target|focus|jump|active/i.test(cls)) cnt += 1;
      }
      return cnt;
    }),
    { message: '点击 #L10-L20 后第 10–20 行全部 11 行须高亮', timeout: 6_000 },
  ).toBe(11);
});

test('T14 [B14] Markdown/HTML 无行号与非 #L 锚点维持渲染预览、带 #L 切源码高亮与 #hash 页内锚点保持原生语义', async ({ page }) => {
  await page.route('https://slow.r339.invalid/**', (r) => r.abort());
  await openSession(page, 'R339_SESSION_MAIN');

  const panel = rightPanel(page);

  // 1) 无行号 MD -> 渲染预览
  await localLinkByText(page, '指南渲染').click();
  await expect(panel).toBeVisible({ timeout: 10_000 });
  await expect(panel.locator('[data-comment-line="8"]'), '无行号 Markdown 链接须维持渲染预览而非源码行号视图').toHaveCount(0);
  await expect(panel).toContainText('这里是概览章节正文');

  // 2) 非 #L 文档锚点 docs/guide.md#overview -> 仍维持渲染预览
  await localLinkByText(page, '指南概览').click();
  await page.waitForTimeout(250);
  await expect(panel.locator('[data-comment-line="8"]'), '非 #L 文档锚点（#overview）须维持渲染预览').toHaveCount(0);

  // 3) 带 #L8 的 Markdown 链接 -> 自动切换源码行号视图并高亮第 8 行
  await localLinkByText(page, '指南第8行').click();
  const mdLine8 = panel.locator('[data-comment-line="8"]').first();
  await expect(mdLine8, 'Markdown 链接带 #L8 须自动切至源码行号视图并可见第 8 行').toBeVisible({ timeout: 8_000 });
  await expect(mdLine8).toContainText('LINE_8_GUIDE_MARKDOWN_TARGET');

  // 4) 带 #L3 的 HTML 链接 -> 自动切换源码行号视图并高亮第 3 行
  await localLinkByText(page, 'HTML第3行').click();
  const htmlLine3 = panel.locator('[data-comment-line="3"]').first();
  await expect(htmlLine3, 'HTML 链接带 #L3 须自动切至源码行号视图并可见第 3 行').toBeVisible({ timeout: 8_000 });

  // 5) 纯页内锚点 [跳转小节](#section-1) -> 保持原生 #section-1 语义，不发 /api/files/read、不弹拦截提示
  let fileReadCalled = false;
  page.on('request', (req) => {
    if (req.url().includes('/api/files/read')) fileReadCalled = true;
  });
  const anchor = anyMsgLinkByText(page, '跳转小节');
  await expect(anchor).toBeVisible();
  await expect(anchor, '页内锚点不得被误判为本地文件链接').not.toHaveAttribute('data-link-kind', 'local-file');
  await expect(anchor, '页内锚点须保留原生 #section-1 href').toHaveAttribute('href', '#section-1');
  await anchor.click();
  await page.waitForTimeout(200);
  expect(fileReadCalled, '点击纯 #hash 页内锚点不得触发 /api/files/read').toBe(false);
  await expect(page.locator('[data-testid="chat-link-notice"]')).toHaveCount(0);
});

test('T15 [B15] POSIX 编码中文空格、Windows 盘符 URI、混合编码含字面 %、中间段 # 与相对符号链接工作区根', async ({ page }) => {
  const m = getManifest();
  await openSession(page, 'R339_SESSION_MAIN');
  const panel = rightPanel(page);

  // 1) POSIX file:// 含 URL 编码中文与空格 + #L3
  await localLinkByText(page, '编码中文空格').click();
  const encLine3 = panel.locator('[data-comment-line="3"]').first();
  await expect(encLine3, '编码中文空格 file:// 链接带 #L3 须打开源码并定位第 3 行').toBeVisible({ timeout: 10_000 });
  await expect(encLine3).toContainText('LINE_3_ENCODED_SPACE_TARGET');

  // 2) 混合编码含字面 %（docs/%E6%96%87%E6%A1%A3/report_100%.md）不报错解码并成功打开
  await localLinkByText(page, '混合裸百分号').click();
  await expect(panel, '混合编码含字面 % 的文件须成功打开且不报 URIError').toContainText('R339_MIXED_PERCENT_OK', { timeout: 10_000 });

  // 3) 中间路径段含 #（C#/app.cs#L5）不误截断路径并定位第 5 行
  await localLinkByText(page, '中间井号路径').click();
  const csLine5 = panel.locator('[data-comment-line="5"]').first();
  await expect(csLine5, 'C#/app.cs#L5 不得误截断中间 #，须打开并定位第 5 行').toBeVisible({ timeout: 10_000 });
  await expect(csLine5).toContainText('LINE_5_CSHARP_HASH_DIR_OK');

  // 4) Windows 盘符 URI 识别为本地文件链接（非 Windows 平台因不在本机工作区被安全门禁温和拒绝而非崩溃）
  const winLink = localLinkByText(page, 'Win盘符路径');
  await expect(winLink, 'Windows 盘符 file:///C:/... 须被识别为本地文件链接').toBeVisible();
  if (process.platform !== 'win32') {
    await winLink.click();
    await expect(page.locator('[data-testid="chat-link-notice"]').first(), 'POSIX 主机点击跨平台 C: 路径应温和拒绝而非抛异常').toBeVisible({ timeout: 6_000 });
  }

  // 5) 相对符号链接挂载的合法工作区根（WS_REL_MOUNT -> ../ws-repo）
  const apiRel = await rawFetch(
    'GET',
    `/api/files/read?path=${encodeURIComponent(path.join(m.wsRelMount, 'src', 'sample.js'))}&within=${encodeURIComponent(m.wsRelMount)}`,
  );
  expect(apiRel.status, '后端 within 须正常兼容相对符号链接挂载的合法工作区根').toBe(200);
  expect(apiRel.json?.content).toContain('LINE_12_TARGET');

  await switchSession(page, 'R339_SESSION_REL', m.wsRelMountName);
  await localLinkByText(page, '相对软链根文件').click();
  await expect(panel.locator('[data-comment-line="5"]').first(), '相对软链挂载工作区点击文件链接须准确定位第 5 行').toBeVisible({ timeout: 10_000 });
});

test('T16 [B16] 越权遍历、段内编码分隔符、前缀擦边、空路径/四斜杠 UNC/端口/认证/非本机 file:// 与双平台保留名变体拦截', async ({ page }) => {
  const m = getManifest();
  await openSession(page, 'R339_SESSION_MAIN');

  // 严格拒绝输出可点击行为的畸形 file://（空路径/四斜杠 UNC/端口/认证/非本机）
  const inertBadLabels = ['空路径file', '四斜杠UNC', '带端口file', '带认证file', '非本机file'];
  for (const label of inertBadLabels) {
    const asLocal = page.locator('[data-link-kind="local-file"]').filter({ hasText: label });
    await expect(asLocal, `${label} 严禁被放行渲染为可点击 local-file 链接`).toHaveCount(0);
    const asClickableA = page.locator('.markdown-content a[href]').filter({ hasText: label });
    await expect(asClickableA, `${label} 不得带有可点击 href`).toHaveCount(0);
  }

  // 点击其余越权/编码分隔符/擦边/保留名变体：均拦截、不发生整页导航、不打开文件、不泄露内容
  const beforeUrl = page.url();
  const blockedLabels = ['越权遍历', '编码反斜杠', '编码正斜杠', '前缀擦边', '保留名nul', '保留名CON'];
  for (const label of blockedLabels) {
    const node = page.locator('.markdown-content').getByText(label, { exact: false }).first();
    await expect(node, `正文中应存在测试项 ${label}`).toBeVisible({ timeout: 5_000 });
    const isLink = await node.evaluate((el) => Boolean(el.closest('a[href], [data-link-kind="local-file"]')));
    if (isLink) {
      await node.click();
      await page.waitForTimeout(150);
      expect(page.url(), `点击越权/违规链接「${label}」绝不得引发浏览器导航离开当前页`).toBe(beforeUrl);
      const notice = page.locator('[data-testid="chat-link-notice"]').first();
      await expect(notice, `点击越权/违规链接「${label}」须展示安全拦截提示 [data-testid="chat-link-notice"]`).toBeVisible({ timeout: 4_000 });
    }
    if (await rightPanel(page).isVisible().catch(() => false)) {
      const panelText = await rightPanel(page).innerText().catch(() => '');
      expect(panelText, `拦截「${label}」后绝不得泄露外部或敏感内容`).not.toContain('SHOULD_NOT_READ');
      expect(panelText).not.toContain('root:x:0:0');
    }
  }

  // 后端接口同步复核前缀擦边与双平台保留名变体（截扩展名+去尾点空格：CON.txt / nul .md / CON   .txt）
  const wq = `within=${encodeURIComponent(m.wsRepo)}`;
  await expectFileReadErr('GET', `path=${encodeURIComponent(m.files.secretAdjacentFile)}&${wq}`, 403, 'FILE_OUTSIDE_WORKSPACE', 'B16 前缀擦边 /ws-repo-secret');
  for (const reserved of ['CON.txt', 'nul .md', 'CON   .txt']) {
    await expectFileReadErr('GET', `path=${encodeURIComponent(path.join(m.wsRepo, 'docs', reserved))}&${wq}`, 403, 'FILE_READ_FORBIDDEN', `B16 保留设备名 ${reserved}`);
  }
});

test('T17 [B17] /api/files/read within 5 级错误优先级（GET+HEAD）、全量逐段软链逃逸/终点黑名单/外部折回与畸形 within 强拦截', async ({ page }) => {
  const m = getManifest();
  const wq = `within=${encodeURIComponent(m.wsRepo)}`;

  // 0) 未传 within 回归守卫：既有正常读取与 404 不变
  const plainOk = await rawFetch('GET', `/api/files/read?path=${encodeURIComponent(m.files.sampleJs)}`);
  expect(plainOk.status, '未传 within 时正常读取须保持 200').toBe(200);
  expect(plainOk.json?.content).toContain('LINE_12_TARGET');
  const plain404 = await rawFetch('GET', `/api/files/read?path=${encodeURIComponent(path.join(m.wsRepo, 'not-found-no-within.js'))}`);
  expect(plain404.status).toBe(404);
  expect(plain404.json?.code).toBe('FILE_READ_NOT_FOUND');

  // 1) 级 1：基础参数校验、显式网络/设备前缀优先 403、within 目录门禁
  for (const method of ['GET', 'HEAD']) {
    // 缺 path / 空 within / 数组 within / 非目录 within / 不存在 within / 控制字符 within -> 400 FILE_READ_INVALID_PATH
    await expectFileReadErr(method, `${wq}`, 400, 'FILE_READ_INVALID_PATH', '缺 path');
    await expectFileReadErr(method, `path=${encodeURIComponent(m.files.sampleJs)}&within=`, 400, 'FILE_READ_INVALID_PATH', '空串 within');
    await expectFileReadErr(method, `path=${encodeURIComponent(m.files.sampleJs)}&${wq}&${wq}`, 400, 'FILE_READ_INVALID_PATH', '多值数组 within');
    await expectFileReadErr(method, `path=${encodeURIComponent(m.files.sampleJs)}&within=${encodeURIComponent(m.files.sampleJs)}`, 400, 'FILE_READ_INVALID_PATH', '非目录 within（普通文件）');
    await expectFileReadErr(method, `path=${encodeURIComponent(m.files.sampleJs)}&within=${encodeURIComponent(path.join(m.runDir, 'no-such-ws'))}`, 400, 'FILE_READ_INVALID_PATH', '不存在 within');
    await expectFileReadErr(method, `path=${encodeURIComponent(m.files.sampleJs)}&within=${encodeURIComponent(`${m.wsRepo}\u0000bad`)}`, 400, 'FILE_READ_INVALID_PATH', '控制字符 within');

    // 显式网络共享与设备/卷前缀 -> 优先 403 FILE_READ_FORBIDDEN
    for (const badPrefix of ['//evil/share/a.txt', '\\\\evil\\share\\a.txt', '\\\\.\\pipe\\x', '\\\\?\\C:\\x', '\\??\\C:\\x', '\\Device\\Harddisk0\\x']) {
      await expectFileReadErr(method, `path=${encodeURIComponent(badPrefix)}&${wq}`, 403, 'FILE_READ_FORBIDDEN', `path 网络/设备前缀 ${badPrefix}`);
      await expectFileReadErr(method, `path=${encodeURIComponent(m.files.sampleJs)}&within=${encodeURIComponent(badPrefix)}`, 403, 'FILE_READ_FORBIDDEN', `within 网络/设备前缀 ${badPrefix}`);
    }

    // within 命中受保护目录 -> 403 FILE_READ_FORBIDDEN
    await expectFileReadErr(method, `path=${encodeURIComponent(m.protectedNetJson)}&within=${encodeURIComponent(m.protectedDir)}`, 403, 'FILE_READ_FORBIDDEN', '受保护目录 within');
  }

  // 2) 级 2 & 3 终点黑名单复核：软链指向受保护目录/ADS/保留设备名/非法盘符冒号 -> 403 FILE_READ_FORBIDDEN（或越界 403）
  await expectFileReadErr('GET', `path=${encodeURIComponent(m.links.symProtected)}&${wq}`, 403, 'FILE_READ_FORBIDDEN', '软链指向受保护核心凭据');
  await expectFileReadErr('GET', `path=${encodeURIComponent(m.links.symWinAds)}&${wq}`, 403, 'FILE_READ_FORBIDDEN', '软链指向备用数据流');
  await expectFileReadErr('GET', `path=${encodeURIComponent(m.links.symReserved)}&${wq}`, 403, 'FILE_READ_FORBIDDEN', '软链指向保留设备名');

  const winColonRes = await rawFetch('GET', `/api/files/read?path=${encodeURIComponent(m.links.symWinColon)}&${wq}`);
  expect(winColonRes.status, '软链目标含盘符冒号须返 403').toBe(403);
  expect(['FILE_READ_FORBIDDEN', 'FILE_OUTSIDE_WORKSPACE']).toContain(winColonRes.headers['x-cgui-error-code']);

  // 3) 级 3 越界、全量软链逃逸与外部折回 -> 一律先于 404 返 403 FILE_OUTSIDE_WORKSPACE（GET + HEAD）
  const outsideCases = [
    ['工作区外不存在路径（绝不以 404 泄露存在性）', path.join(m.outsideBox, 'never-exists-secret.txt')],
    ['实体软链逃逸', m.links.symDirect],
    ['中间段软链逃逸', path.join(m.links.symDir, 'nested.txt')],
    ['多跳软链逃逸', m.links.symHop1],
    ['悬空软链逃逸', m.links.symDangling],
    ['软链指向外部后 .. 折回工作区', `${m.links.symBounce}/../ws-repo/src/sample.js`],
    ['经外部存在目录 .. 折回工作区', `${m.outsideBox}/../ws-repo/src/sample.js`],
    ['经外部不存在目录 .. 折回工作区', `${path.join(m.runDir, 'nonexistent-outside-dir')}/../ws-repo/src/sample.js`],
  ];
  for (const [label, targetPath] of outsideCases) {
    for (const method of ['GET', 'HEAD']) {
      await expectFileReadErr(method, `path=${encodeURIComponent(targetPath)}&${wq}`, 403, 'FILE_OUTSIDE_WORKSPACE', label);
    }
  }

  // 4) 前端点击工作区内软链逃逸链接 -> 拒绝打开并展示 [data-testid="chat-link-notice"]
  await openSession(page, 'R339_SESSION_MAIN');
  for (const label of ['直连软链逃逸', '悬空软链逃逸', '折回软链逃逸']) {
    const el = page.locator('.markdown-content').getByText(label, { exact: false }).first();
    await expect(el).toBeVisible();
    await el.click();
    await expect(page.locator('[data-testid="chat-link-notice"]').first(), `前端点击「${label}」须展示安全拒绝提示`).toBeVisible({ timeout: 6_000 });
    if (await rightPanel(page).isVisible().catch(() => false)) {
      const panelText = await rightPanel(page).innerText().catch(() => '');
      expect(panelText).not.toContain('OUTSIDE_SECRET_DO_NOT_LEAK');
    }
  }
});

test('T18 [B18] 级 4 不存在文件、级 5 目录/尾斜杠/经文件向下寻址精准细分与无关联工作区零请求提示', async ({ page }) => {
  const m = getManifest();
  const wq = `within=${encodeURIComponent(m.wsRepo)}`;

  // 1) 后端精确校验级 4 与级 5（GET + HEAD）
  for (const method of ['GET', 'HEAD']) {
    await expectFileReadErr(method, `path=${encodeURIComponent(path.join(m.wsRepo, 'src', 'not-found.js'))}&${wq}`, 404, 'FILE_READ_NOT_FOUND', '工作区内不存在文件');
    await expectFileReadErr(method, `path=${encodeURIComponent(path.join(m.wsRepo, 'src'))}&${wq}`, 400, 'FILE_IS_DIRECTORY', '工作区内目录');
    await expectFileReadErr(method, `path=${encodeURIComponent(`${m.files.sampleJs}/`)}&${wq}`, 400, 'FILE_READ_INVALID_PATH', '普通文件尾斜杠 /');
    await expectFileReadErr(method, `path=${encodeURIComponent(`${m.files.sampleJs}/.`)}&${wq}`, 400, 'FILE_READ_INVALID_PATH', '普通文件尾 /.');
    await expectFileReadErr(method, `path=${encodeURIComponent(`${m.files.sampleJs}/child`)}&${wq}`, 400, 'FILE_READ_INVALID_PATH', '经普通文件向下寻址');
  }

  // 2) 前端点击区分提示且不破坏已有右侧面板内容
  await openSession(page, 'R339_SESSION_MAIN');
  // 先正常打开 sample.js 作为已有右侧面板内容基线
  await localLinkByText(page, 'sample.js').click();
  const panel = rightPanel(page);
  await expect(panel).toContainText('LINE_12_TARGET', { timeout: 10_000 });

  const notice = page.locator('[data-testid="chat-link-notice"]').first();

  await localLinkByText(page, '已删缺失文件').click();
  await expect(notice, '点击已删除文件须展示文件不存在提示').toBeVisible({ timeout: 6_000 });
  await expect(notice).toContainText(/不存在|找不到|未找到/);
  await expect(panel, '文件不存在提示不得破坏当前已打开的右侧面板内容').toContainText('LINE_12_TARGET');

  await localLinkByText(page, '工作区目录').click();
  await expect(notice, '点击目录链接须明确提示目标为目录而非文件').toBeVisible({ timeout: 6_000 });
  await expect(notice).toContainText(/目录|文件夹/);

  for (const invalidLabel of ['文件尾斜杠', '经文件向下寻址']) {
    const node = page.locator('.markdown-content').getByText(invalidLabel, { exact: false }).first();
    await node.click();
    await expect(notice, `点击「${invalidLabel}」须提示路径无效`).toBeVisible({ timeout: 6_000 });
    await expect(notice).toContainText(/无效|非法|路径|不能打开|不支持/);
  }

  // 3) 无关联工作区场景：将专用孤立测试项目 ws-no-cwd 的工作区路径置空以模拟未关联工作区会话，
  //    验证点击相对、绝对与 file:// 本地链接不发起 /api/files/read 并提示未关联工作区
  await page.route((u) => u.pathname === '/api/projects', async (route) => {
    const resp = await route.fetch();
    const data = await resp.json().catch(() => null);
    const stripNoCwd = (item) => {
      if (!item || typeof item !== 'object') return item;
      const hit = item.hash === m.wsNoCwdHash
        || item.id === m.wsNoCwdHash
        || item.path === m.wsNoCwd
        || item.cwd === m.wsNoCwd
        || item.name === m.wsNoCwdName;
      if (!hit) return item;
      return { ...item, path: '', cwd: '', realPath: '', exists: false };
    };
    const next = Array.isArray(data)
      ? data.map(stripNoCwd)
      : (data && Array.isArray(data.projects) ? { ...data, projects: data.projects.map(stripNoCwd) } : data);
    await route.fulfill({ status: resp.status(), contentType: 'application/json', body: JSON.stringify(next) });
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await switchSession(page, 'R339_SESSION_NO_WS', m.wsNoCwdName);

  let readCountNoWs = 0;
  page.on('request', (req) => {
    if (req.url().includes('/api/files/read')) readCountNoWs += 1;
  });

  for (const label of ['无工作区相对', '无工作区绝对', '无工作区file']) {
    const link = localLinkByText(page, label).or(anyMsgLinkByText(page, label)).first();
    await expect(link, `无关联工作区会话中应可见链接 ${label}`).toBeVisible({ timeout: 6_000 });
    await link.click();
    await expect(notice, `无关联工作区点击「${label}」须展示明确未关联工作区提示`).toBeVisible({ timeout: 6_000 });
    await expect(notice).toContainText('当前未关联工作区，无法定位本地文件');
  }
  expect(readCountNoWs, '无关联工作区状态下点击任意本地文件链接绝不得发起 /api/files/read 请求').toBe(0);
});

test('T19 [B19] 超界行号 #L9999 钳位高亮末行轻提示与超 4000 行大文件降级轻量只读定位', async ({ page }) => {
  await openSession(page, 'R339_SESSION_MAIN');
  const panel = rightPanel(page);

  // 1) short.js 仅 8 行，点击 #L9999 -> 钳位高亮至第 8 行并给轻提示
  await localLinkByText(page, '超界末行').click();
  await expect(panel).toBeVisible({ timeout: 10_000 });
  const lastLine = panel.locator('[data-comment-line="8"]').first();
  await expect(lastLine, '超界行号 #L9999 须钳位定位至末行（第 8 行）').toBeVisible({ timeout: 10_000 });
  await expect(lastLine).toContainText('LAST_LINE_8');

  const clampNotice = page.locator('[data-testid="chat-link-notice"]').first()
    .or(panel.getByText(/末行|超出|已定位到第\s*8\s*行|共\s*8\s*行/).first());
  await expect(clampNotice, '超界行号须给出钳位末行轻提示').toBeVisible({ timeout: 6_000 });

  // 2) huge.js 为 4500 行（> 4000 行），点击 #L3500 -> 降级轻量只读视图、滚动至大致 3500 行并展示降级提示
  await localLinkByText(page, '超大文件3500行').click();
  await expect(panel, '超 4000 行大文件须展示降级提示（轻量/只读/超过 4000 行）').toContainText(/4000|过大|轻量|降级|只读/, { timeout: 12_000 });
  // 验证不把全部 4500 行渲染成可评论逐行 DOM 导致卡死，同时已滚动离开顶部指向大致位置
  const hugeState = await panel.evaluate(() => {
    const commentLines = document.querySelectorAll('[data-testid="right-panel-shell"] [data-comment-line]').length;
    const scrollers = [...document.querySelectorAll('[data-testid="right-panel-shell"] *')]
      .filter((el) => el.scrollHeight > el.clientHeight + 200);
    const maxScrollRatio = scrollers.reduce((best, el) => {
      const ratio = el.scrollTop / Math.max(1, el.scrollHeight - el.clientHeight);
      return Math.max(best, ratio);
    }, 0);
    const hasNear3500Text = (document.querySelector('[data-testid="right-panel-shell"]')?.textContent || '').includes('HUGE_LINE_3500');
    return { commentLines, maxScrollRatio, hasNear3500Text };
  });
  expect(hugeState.commentLines, '超大文件应降级为轻量视图，不应全量渲染 4500 个可评论行 DOM').toBeLessThan(4000);
  expect(
    hugeState.maxScrollRatio > 0.35 || hugeState.hasNear3500Text,
    `超大文件 #L3500 须滚动至大致目标位置（scrollRatio=${hugeState.maxScrollRatio.toFixed(2)}, has3500=${hugeState.hasNear3500Text}）`,
  ).toBe(true);
});
