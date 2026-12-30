// r352-ui-polish-and-settings-ux 纯黑盒 UI 验收（一）：T04–T07（覆盖 B01–B06）
// 1) 思考与工具合并唯一折叠行、左 1px 细竖线时间线、纯思考一次直展、流式展开结束保持、14px 正文同步字号与三层层次
// 2) 内置浏览器首次打开/启动中/失败崩溃/新建空白页/外置独立窗口非空白、起始页导航/失败显错/返回起始页/切标签闭环
import fs from 'node:fs';
import path from 'node:path';
import {
  startIsolatedServer,
  startLocalTargetHttp,
  WIN_SDK_FAKE_CLI_SKIP,
  waitFor,
} from './helpers/harness.mjs';
import {
  test,
  expect,
  allowExpectedConsoleError,
  urlMatchesPath,
  bootApp,
  openSessionByTitle,
  clickQuickTool,
  measureBox,
  stopAllActiveChats,
  parseRgba,
} from './helpers/ui-helpers.mjs';

let srv;
let ws;

test.beforeAll(async () => {
  srv = await startIsolatedServer({ tag: 'r352-ui-fold-browser' });
  ws = srv.createWorkspace('r352-fold-ws', { initGit: true });
});

test.afterEach(async () => {
  if (srv) await stopAllActiveChats(srv.base);
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

test('T04 [B01 / B02] 混合思考与工具合并为唯一一行折叠头、左 1px 时间线、纯思考一次直展与流式展开结束保持', async ({ page }) => {
  const srcFile = path.join(ws.cwd, 'src', 'app.js');
  const docFile = path.join(ws.cwd, 'docs', 'summary.md');
  fs.mkdirSync(path.dirname(docFile), { recursive: true });
  fs.writeFileSync(docFile, '# Summary\n\nR352 summary.\n');

  const longThinking = `R352_PURE_THINKING_HEAD_LINE\n${'这是用于验证展开全部的超长思考细节段落。'.repeat(40)}`;
  const sess = srv.seedSession(ws, {
    title: 'T04思考工具合并折叠会话',
    turns: [
      {
        q: '第 1 轮：执行思考并调用编辑与命令工具',
        thinking: 'R352_MIXED_THINKING_CONTENT 分析 app.js 的问候函数修改点与测试命令',
        tools: [
          {
            id: 'toolu_t04_edit',
            name: 'Edit',
            input: { file_path: srcFile, old_string: 'hello', new_string: 'hi there\n// updated' },
            result: 'Edited src/app.js successfully',
          },
          {
            id: 'toolu_t04_bash',
            name: 'Bash',
            input: { command: 'echo step_cmd_01' },
            result: 'r352_timeline_output_ok',
          },
        ],
        a: 'R352_T04_MIXED_FINAL_ANSWER 已完成修改与验证。',
      },
      {
        q: '第 2 轮：仅思考不调用工具',
        finalThinking: longThinking,
        a: 'R352_T04_PURE_THINKING_ANSWER 仅思考完毕。',
      },
    ],
  });

  await bootApp(page, srv.base);
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'R352_T04_PURE_THINKING_ANSWER' });

  // 1) 第 1 轮：混合思考 + 工具仅合并为「唯一一行」折叠头（绝不拆为思考行 + 工具行两行）
  //    通过定位最终正文上方同一回合容器内的折叠头按钮进行黑盒校验
  const turn1HeadingInfo = await page.evaluate(() => {
    const answerEl = [...document.querySelectorAll('*')].find(
      (el) => el.childElementCount === 0 && (el.textContent || '').includes('R352_T04_MIXED_FINAL_ANSWER'),
    );
    if (!answerEl) return null;
    // 向上找到单条助手消息容器（不含第 2 轮正文）
    let container = answerEl.parentElement;
    while (container && container.parentElement && !(container.parentElement.textContent || '').includes('R352_T04_PURE_THINKING_ANSWER')) {
      container = container.parentElement;
    }
    if (!container) return null;
    const ansTop = answerEl.getBoundingClientRect().top;
    const headerBtns = [...container.querySelectorAll('button')].filter((b) => {
      const r = b.getBoundingClientRect();
      return r.width > 20 && r.height > 10 && r.bottom <= ansTop + 4;
    });
    return headerBtns.map((b) => {
      const cs = getComputedStyle(b);
      return {
        text: (b.textContent || '').trim(),
        svgCount: b.querySelectorAll('svg').length,
        borderLeftW: parseFloat(cs.borderLeftWidth || '0'),
        fontSize: parseFloat(cs.fontSize || '0'),
      };
    });
  });

  expect(turn1HeadingInfo, '须定位到第 1 轮混合思考+工具折叠头').toBeTruthy();
  expect(turn1HeadingInfo.length, `混合思考+工具必须合并为唯一 1 行折叠头，实测 ${JSON.stringify(turn1HeadingInfo)}`).toBe(1);
  const head1 = turn1HeadingInfo[0];
  expect(head1.svgCount, `合并折叠头严禁含图标或展开箭头，实测 svgCount=${head1.svgCount}`).toBe(0);
  expect(head1.borderLeftW, '收起态合并折叠头不得有左侧灰条边框').toBeLessThanOrEqual(0.5);
  expect(head1.text, '含工具折叠头须以自然动作短语呈现编辑对象或命令概要与增删统计').toMatch(/app\.js|编辑|命令|运行|\+\d+/);

  // 点击合并折叠头展开 -> 左侧 1px 细竖线时间线串联思考与工具步骤，无外层封闭边框盒，点击单条工具才展开命令输出
  const mixedToggle = page.locator('button').filter({ hasText: head1.text.slice(0, 12) }).first();
  await mixedToggle.click();
  await expect(page.getByText('R352_MIXED_THINKING_CONTENT').first(), '展开混合时间线须可见思考正文').toBeVisible({ timeout: 6_000 });
  // 默认单行工具不提前展开命令输出详情
  await expect(page.getByText('r352_timeline_output_ok'), '展开时间线时单条工具默认折叠不预先展开明细').toHaveCount(0);

  // 验证展开时间线左侧存在 1px 竖向细线且无封闭外框
  const timelineStyle = await page.getByText('R352_MIXED_THINKING_CONTENT').first().evaluate((el) => {
    let cur = el;
    for (let i = 0; i < 6 && cur; i += 1, cur = cur.parentElement) {
      const cs = getComputedStyle(cur);
      const blw = parseFloat(cs.borderLeftWidth || '0');
      const brw = parseFloat(cs.borderRightWidth || '0');
      const btw = parseFloat(cs.borderTopWidth || '0');
      if (blw >= 0.5 && blw <= 2 && brw === 0 && btw === 0) {
        return { foundLeftLine: true, blw, brw, btw };
      }
    }
    return { foundLeftLine: false };
  });
  expect(timelineStyle.foundLeftLine, '展开态时间线须具备无外框左侧 1px 细竖线').toBe(true);

  // 点击工具步骤行才展开单层命令输出（精准匹配单条命令步骤，排除外层混合折叠头）
  const bashRow = page.locator('button, [role="button"]')
    .filter({ hasText: /echo step_cmd_01/ })
    .filter({ hasNotText: head1.text })
    .first();
  await expect(bashRow, '时间线内须可见包含 echo step_cmd_01 的 Bash 单行工具步骤').toBeVisible({ timeout: 6_000 });
  await bashRow.click();
  await expect(page.getByText('r352_timeline_output_ok').first(), '点击单条工具后须展开命令输出明细').toBeVisible({ timeout: 6_000 });

  // 2) 第 2 轮：纯单块思考仅需点击 1 次即直接展开思考正文，再点收起
  const pureHead = page.locator('button').filter({ hasText: /思考.*R352_PURE_THINKING_HEAD_LINE|思考\s*·/ }).first();
  await expect(pureHead, '纯思考回合须展示「思考 · <首句预览>」折叠头').toBeVisible({ timeout: 8_000 });
  await pureHead.click();
  await expect(page.getByText('R352_PURE_THINKING_HEAD_LINE').first(), '纯思考点击 1 次即须直接展开完整正文').toBeVisible({ timeout: 6_000 });
  await pureHead.click();
  await expect(page.getByText('这是用于验证展开全部的超长思考细节段落').first(), '再次点击纯思考头须收起正文').toBeHidden({ timeout: 6_000 });

  // 3) 流式期间主动展开过程组，生成结束收敛时必须保持展开不突然合拢（Windows 跳过假 CLI 流式子段）
  if (!WIN_SDK_FAKE_CLI_SKIP) {
    const startedFlag = 't04-stream-started.flag';
    const releaseFlag = 't04-stream-release.flag';
    srv.writeScript('t04-stream-keep-open', [
      { thinking: 'R352_LIVE_STREAM_THINKING 流式展开保持校验' },
      { toolCall: { id: 'toolu_t04_live', name: 'Read', input: { file_path: docFile }, requireApproval: false, result: '# Summary' } },
      { touchFile: startedFlag },
      { waitFile: releaseFlag, timeoutMs: 25_000 },
      { say: 'R352_T04_STREAM_DONE_KEEP_OPEN' },
    ]);

    const input = page.locator('[data-cgui="composer-input"], [data-cgui="composer"] textarea').first();
    await input.fill('验证流式展开结束保持 R352_SCRIPT:t04-stream-keep-open');
    await input.press('Enter');

    expect(await waitFor(() => srv.hasCtl(startedFlag), 15_000), '假 CLI 须进入流式等待点').toBeTruthy();

    // 在流式期间点击展开第 3 轮最新过程折叠头（限定在对话流助手区，排除前两轮历史与底部输入区思考按钮）
    const liveFoldBtn = page.locator('[data-cgui="message-assistant"]')
      .filter({ hasNotText: 'R352_T04_MIXED_FINAL_ANSWER' })
      .filter({ hasNotText: 'R352_T04_PURE_THINKING_ANSWER' })
      .locator('button')
      .filter({ hasText: /思考|读取|summary\.md|步骤|过程/ })
      .first()
      .or(page.locator('button').filter({ hasText: /读取|summary\.md/ }).last());
    await expect(liveFoldBtn, '流式运行期间须呈现过程折叠头').toBeVisible({ timeout: 8_000 });
    await liveFoldBtn.click();
    await expect(page.getByText('R352_LIVE_STREAM_THINKING').first(), '流式期间点击须展开思考正文').toBeVisible({ timeout: 6_000 });

    // 放行流式结束 -> 等待最终正文到达 -> 已展开的思考正文必须依然保持可见不自动合拢
    srv.touchCtl(releaseFlag);
    await expect(page.getByText('R352_T04_STREAM_DONE_KEEP_OPEN').first()).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(300);
    await expect(page.getByText('R352_LIVE_STREAM_THINKING').first(), '流式期间手动展开的过程组在回合结束后必须保持展开').toBeVisible();
  }
});

test('T05 [B03] 思考与工具字号与消息正文严格一致（默认 ~14px）、四档字号等比联动与三层视觉层次', async ({ page }) => {
  const srcFile = path.join(ws.cwd, 'src', 'app.js');
  const docFile = path.join(ws.cwd, 'docs', 'b03-note.md');
  fs.mkdirSync(path.dirname(docFile), { recursive: true });
  fs.writeFileSync(docFile, '# B03 产物\n');

  const sess = srv.seedSession(ws, {
    title: 'T05字号一致与三层层次会话',
    turns: [
      {
        q: '检验过程折叠区、正文与末尾双条的字号及三层结构',
        thinking: 'R352_B03_THINKING_TEXT 核对字号与正文一致',
        tools: [
          { id: 'toolu_b03_w', name: 'Write', input: { file_path: docFile, content: '# B03 产物\n' }, result: 'Created' },
          { id: 'toolu_b03_e', name: 'Edit', input: { file_path: srcFile, old_string: 'hello', new_string: 'hola' }, result: 'Edited' },
        ],
        a: 'R352_B03_BODY_PARAGRAPH_SAMPLE 正文段落用于精确对比计算字号。',
      },
    ],
  });

  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'R352_B03_BODY_PARAGRAPH_SAMPLE' });

  const measureSizes = async () => page.evaluate(() => {
    const findLeaf = (needle) => [...document.querySelectorAll('*')].find(
      (el) => el.childElementCount === 0 && (el.textContent || '').includes(needle),
    );
    const bodyEl = findLeaf('R352_B03_BODY_PARAGRAPH_SAMPLE');
    const bodyFs = bodyEl ? parseFloat(getComputedStyle(bodyEl).fontSize) : 0;
    const bodyColor = bodyEl ? getComputedStyle(bodyEl).color : '';
    const thinkEl = findLeaf('R352_B03_THINKING_TEXT');
    const thinkFs = thinkEl ? parseFloat(getComputedStyle(thinkEl).fontSize) : 0;
    const thinkColor = thinkEl ? getComputedStyle(thinkEl).color : '';
    return { bodyFs, thinkFs, bodyColor, thinkColor };
  });

  // 限定在助手回复区定位合并折叠头并排除上方用户气泡「重新编辑」按钮，先测收起态字号与颜色，再展开测思考正文字号
  const assistantBubble = page.locator('main [data-message-id], main article, main > div').filter({
    hasText: 'R352_B03_BODY_PARAGRAPH_SAMPLE',
    hasNotText: '检验过程折叠区',
  }).last();
  const foldHeadScope = (await assistantBubble.count()) > 0 ? assistantBubble : page.locator('main');
  const foldHead = foldHeadScope.locator('button:not([title*="重新编辑"]):not([aria-label*="重新编辑"])')
    .filter({ hasText: /b03-note\.md|app\.js|编辑|写入/ })
    .filter({ hasNotText: /重新编辑/ })
    .first();
  await expect(foldHead, '须显示合并折叠头').toBeVisible({ timeout: 10_000 });
  const headFsDefault = await foldHead.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  const headColorDefault = await foldHead.evaluate((el) => getComputedStyle(el).color);

  await foldHead.click();
  await expect(page.getByText('R352_B03_THINKING_TEXT').first()).toBeVisible({ timeout: 6_000 });

  const defMetrics = await measureSizes();
  expect(defMetrics.bodyFs, `默认标准档正文计算字号须约 14px，实测 ${defMetrics.bodyFs}px`).toBeGreaterThanOrEqual(13.5);
  expect(defMetrics.bodyFs).toBeLessThanOrEqual(15.0);
  expect(Math.abs(headFsDefault - defMetrics.bodyFs), `折叠头字号(${headFsDefault})须与正文(${defMetrics.bodyFs})偏差 ≤ 0.5px`).toBeLessThanOrEqual(0.5);
  expect(Math.abs(defMetrics.thinkFs - defMetrics.bodyFs), `展开思考字号(${defMetrics.thinkFs})须与正文(${defMetrics.bodyFs})偏差 ≤ 0.5px`).toBeLessThanOrEqual(0.5);
  // 过程文字使用次级淡色以颜色深浅与正文区分
  expect(headColorDefault, '过程折叠头默认应使用区别于主正文色的次级淡色').not.toBe(defMetrics.bodyColor);

  // 三层垂直顺序：折叠过程区 -> 主正文 -> 底部产物/更改文件审查条
  const headBox = await measureBox(foldHead, '顶部过程折叠行');
  const bodyBox = await measureBox(page.getByText('R352_B03_BODY_PARAGRAPH_SAMPLE').first(), '中间主正文');
  const artBar = page.getByTestId('turn-artifacts-bar').first();
  await expect(artBar).toBeVisible({ timeout: 8_000 });
  const artBox = await measureBox(artBar, '底部产物条');
  expect(headBox.y).toBeLessThan(bodyBox.y);
  expect(bodyBox.y).toBeLessThan(artBox.y);

  // 依次切换「小 / 标准 / 大 / 特大」四档字号，校验过程字号与正文始终同步联动（差值 ≤ 0.5px 且单调递增）
  const themeBtn = page.locator('[data-cgui="theme-btn"]').first();
  await themeBtn.click();
  const fontTab = page.getByRole('tab', { name: '字体', exact: true }).first();
  await expect(fontTab).toBeVisible({ timeout: 6_000 });
  await fontTab.click();

  const recorded = [];
  for (const label of ['小', '标准', '大', '特大']) {
    const btn = page.getByRole('button', { name: label, exact: true }).first();
    await expect(btn, `外观 → 字体须含「${label}」档`).toBeVisible({ timeout: 6_000 });
    await btn.click();
    await page.waitForTimeout(80);
    const m = await measureSizes();
    const hFs = await foldHead.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    expect(Math.abs(hFs - m.bodyFs), `字号「${label}」档折叠头(${hFs})与正文(${m.bodyFs})须保持严格一致`).toBeLessThanOrEqual(0.5);
    expect(Math.abs(m.thinkFs - m.bodyFs), `字号「${label}」档思考正文(${m.thinkFs})与正文(${m.bodyFs})须保持严格一致`).toBeLessThanOrEqual(0.5);
    recorded.push(m.bodyFs);
  }
  expect(recorded[0]).toBeLessThan(recorded[1]);
  expect(recorded[1]).toBeLessThan(recorded[2]);
  expect(recorded[2]).toBeLessThan(recorded[3]);
  // 复位标准字号
  await page.getByRole('button', { name: '标准', exact: true }).first().click();
  await page.keyboard.press('Escape');
});

test('T06 [B04 / B05] 内置浏览器首次打开、启动中/失败崩溃、新建空白标签与外置独立窗口均非空白铺满可视高', async ({ page }) => {
  allowExpectedConsoleError(page, /500|502|503|managed-browser/i);

  await bootApp(page, srv.base, { cleanStorage: true });

  // 1) 全新会话首次点击左栏默认常驻「浏览器」-> 铺满可视高且立即展示清晰非空白起始引导页
  await clickQuickTool(page, '浏览器');
  const panel = page.getByTestId('managed-browser-panel').first();
  await expect(panel, '点击浏览器须打开内置浏览器面板').toBeVisible({ timeout: 12_000 });

  const vp = page.viewportSize();
  const panelBox = await measureBox(panel, '内置浏览器面板');
  expect(panelBox.height, `浏览器面板高度(${panelBox.height}px)须铺满工作区可视高（≥ 60% 视口高）`).toBeGreaterThanOrEqual(vp.height * 0.6);

  // 起始引导页非空白：具备快捷地址/常见本机端口与清晰引导文案
  const startText = (await panel.innerText()).trim();
  expect(startText.length, '首次打开内置浏览器主体不得空白').toBeGreaterThan(20);
  expect(startText, '起始引导页须呈现常见本机开发端口或引导说明').toMatch(/localhost|3000|5173|8080|启动|地址/);
  await expect(panel.getByTestId('browser-address-input').first(), '地址栏须立即可用').toBeVisible();

  // 2) 窄窗浮动场景下同样非空白无塌陷
  await page.setViewportSize({ width: 920, height: 760 });
  await page.waitForTimeout(160);
  const narrowBox = await measureBox(panel, '窄窗内置浏览器面板');
  expect(narrowBox.height, '窄窗浮动场景浏览器面板不得塌陷').toBeGreaterThanOrEqual(400);
  await page.setViewportSize({ width: 1440, height: 900 });

  // 3) 模拟受管启动失败（r362 移除手动「启动内嵌画布」按钮后经地址栏按需拉起）-> 立即展示错误卡（含重试与返回起始页），绝不永久卡在加载态
  const launchRoute = (u) => urlMatchesPath(u.toString(), '/api/managed-browser/launch');
  await page.route(launchRoute, (route) => route.fulfill({
    status: 500,
    contentType: 'application/json',
    body: JSON.stringify({ ok: false, code: 'LAUNCH_FAILED', error: 'R352_SIMULATED_CHROME_CRASH' }),
  }));

  const launchBtn = panel.getByRole('button', { name: /启动内嵌画布|启动受管浏览器|启动浏览器/ }).first();
  if (await launchBtn.isVisible().catch(() => false)) {
    await launchBtn.click();
  } else {
    const addr = panel.getByTestId('browser-address-input').first();
    await addr.fill('https://example.com');
    await addr.press('Enter');
  }
  await expect(panel, '启动失败须立即展示清晰错误提示而非纯白或永久卡死').toContainText(/失败|重试|R352_SIMULATED_CHROME_CRASH|错误/, { timeout: 10_000 });
  await expect(panel.getByRole('button', { name: /重试|返回起始页/ }).first(), '错误卡须提供重试或返回起始页操作').toBeVisible({ timeout: 6_000 });
  const backStart = panel.getByRole('button', { name: /返回起始页/ }).first();
  if (await backStart.isVisible().catch(() => false)) {
    await backStart.click();
    await expect(panel).toContainText(/localhost|3000|5173|8080|起始/);
  }
  await page.unroute(launchRoute);

  // 4) 模拟受管浏览器处于运行中 + 空白标签页（about:blank）与外置独立窗口态 -> 均展示清晰引导/状态卡而非空白
  // 仅限本模拟运行段：真实受管浏览器未启动，常驻画布请求 POST /api/managed-browser/canvas-token 会收到预期 409 Conflict
  allowExpectedConsoleError(page, /\b409\b|Conflict|canvas-token/i);
  let simState = {
    ok: true,
    chrome: { found: true, path: '/fake/chrome', version: '132.0' },
    instance: { running: true, state: 'running', mode: 'embedded', profileId: 'default' },
    tabs: [{ id: 'tab-blank-1', url: 'about:blank', title: '新标签页', active: true }],
  };
  await page.route((u) => urlMatchesPath(u.toString(), '/api/managed-browser/status'), (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(simState),
  }));
  await page.route((u) => urlMatchesPath(u.toString(), '/api/managed-browser/tabs'), (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, tabs: simState.tabs }),
  }));
  await page.route((u) => urlMatchesPath(u.toString(), '/api/managed-browser/canvas-token'), (route) => route.fulfill({
    status: 409,
    contentType: 'application/json',
    body: JSON.stringify({ ok: false, code: 'BROWSER_NOT_RUNNING', error: 'simulated embedded browser without live canvas' }),
  }));

  await page.reload({ waitUntil: 'domcontentloaded' });
  await clickQuickTool(page, '浏览器');
  const panelBlank = page.getByTestId('managed-browser-panel').first();
  await expect(panelBlank).toBeVisible({ timeout: 10_000 });
  // 等待浏览器偏好异步加载完成并渲染起始引导区域，避免抢跑读取水合前占位文本
  await expect(
    panelBlank.getByTestId('browser-start-guide').first(),
    '运行中空白标签页须在偏好加载完成后稳定展示起始引导',
  ).toBeVisible({ timeout: 10_000 });
  const blankText = (await panelBlank.innerText()).trim();
  expect(blankText.length, '运行中空白标签页必须显示起始引导而非纯白空板').toBeGreaterThan(20);
  expect(blankText).toMatch(/localhost|3000|5173|8080|起始|输入/);

  // 切换模拟为外置独立窗口态 -> 清晰展示独立窗口运行状态卡（含「收回内嵌画布」「聚焦窗口」）
  simState = {
    ...simState,
    instance: { running: true, state: 'running', mode: 'window', profileId: 'default' },
    tabs: [{ id: 'tab-ext-1', url: 'https://example.com', title: 'Example', active: true }],
  };
  await page.reload({ waitUntil: 'domcontentloaded' });
  await clickQuickTool(page, '浏览器');
  const panelWin = page.getByTestId('managed-browser-panel').first();
  await expect(panelWin).toBeVisible({ timeout: 10_000 });
  await expect(panelWin.getByRole('button', { name: /收回内嵌画布/ }).first(), '外置独立窗口态须展示「收回内嵌画布」按钮').toBeVisible({ timeout: 10_000 });
  await expect(panelWin.getByRole('button', { name: /聚焦窗口|聚焦/ }).first(), '外置独立窗口态须展示「聚焦窗口」按钮').toBeVisible({ timeout: 8_000 });
});

test('T07 [B06] 起始页导航本地页面无缝切换、导航失败显错、稳定返回起始页与切换非空标签收起引导', async ({ page }) => {
  allowExpectedConsoleError(page, /403|500|502|ERR_|web-preview/i);
  const target = await startLocalTargetHttp();
  try {
    await bootApp(page, srv.base, { cleanStorage: true });
    await clickQuickTool(page, '浏览器');
    const panel = page.getByTestId('managed-browser-panel').first();
    await expect(panel).toBeVisible({ timeout: 12_000 });

    const addrInput = panel.getByTestId('browser-address-input').first();
    await expect(addrInput).toBeVisible();

    // 1) 从起始页输入有效本地开发地址并回车 -> 起始引导自动收起并展示目标网页内容
    await addrInput.fill(`${target.base}/hello-r352`);
    await addrInput.press('Enter');
    const iframe = panel.locator('iframe').first();
    await expect(iframe, '导航至有效本机地址须渲染网页预览 iframe').toBeVisible({ timeout: 15_000 });
    await expect(panel.frameLocator('iframe').first().locator('#r352-target-title'), 'iframe 须展示目标本地网页内容').toContainText('R352_LOCAL_TARGET_OK', { timeout: 12_000 });

    // 2) 触发导航失败（模拟后端 web-preview 返回 502 不可达）-> 清晰显示错误提示（含重试/返回起始页），不被起始页遮挡吞错
    const previewSessionRoute = (u) => urlMatchesPath(u.toString(), '/api/web-preview/session');
    await page.route(previewSessionRoute, (route) => route.fulfill({
      status: 502,
      contentType: 'application/json',
      body: JSON.stringify({ ok: false, code: 'UPSTREAM_UNREACHABLE', error: '目标端口不可达' }),
    }));
    await addrInput.fill('http://127.0.0.1:6739/unreachable-r352');
    await addrInput.press('Enter');
    await expect(panel, '导航失败须明确呈现错误提示而非吞错回白板').toContainText(/不可达|失败|错误|重试/, { timeout: 10_000 });

    // 3) 点击「返回起始页」-> 立即稳定返回起始引导页
    const homeBtn = panel.getByRole('button', { name: /返回起始页|起始页/ }).first();
    if (await homeBtn.isVisible().catch(() => false)) {
      await homeBtn.click();
      await page.waitForTimeout(250);
      await expect(panel, '点击返回起始页须稳定呈现起始引导内容').toContainText(/localhost|3000|5173|8080|起始/);
    }
    await page.unroute(previewSessionRoute);

    // 4) 从起始页再次导航回有效本地页 -> 引导页自动收起并重新显示目标页
    await addrInput.fill(`${target.base}/second-page`);
    await addrInput.press('Enter');
    await expect(panel.frameLocator('iframe').first().locator('#r352-target-title')).toContainText('R352_LOCAL_TARGET_OK', { timeout: 12_000 });
  } finally {
    await target.close();
  }
});
