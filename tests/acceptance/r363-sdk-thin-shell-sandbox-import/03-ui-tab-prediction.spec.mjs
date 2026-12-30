// r363-sdk-thin-shell-sandbox-import Playwright 双引擎 UI 黑盒验收（一）：T07–T08
// 覆盖：§1.1 第 1 节及行为清单 B01（空框 Tab 接纳 / 长按防重 / Esc 忽略）与 B02（Tab 零冲突矩阵）
import {
  WIN_SDK_FAKE_CLI_SKIP,
  startIsolatedServer,
} from './helpers/harness.mjs';
import {
  bootApp,
  composerInputOf,
  dispatchImeTab,
  ensureFrontendBuilt,
  expect,
  openSessionByTitle,
  registerTeardown,
  sendMessageInScope,
  test,
} from './helpers/ui-helpers.mjs';

/** 定位包含目标预测建议文本的可见预测胶囊元素（严格排除 <textarea> 自身及其祖先/后代容器） */
function suggestionPillOf(page, suggestionText) {
  return page.locator('button, [role="button"], div')
    .filter({ hasText: suggestionText })
    .filter({ has: page.locator('xpath=self::*[not(ancestor-or-self::textarea) and not(.//textarea)]') })
    .last();
}

test('T07 [B01] 空框单按 Tab 接纳预测建议（含 Tab 轻提示、不自动发送、长按不重复）、Esc 忽略且保留原有点击行为', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));
  ensureFrontendBuilt();

  const srv = await startIsolatedServer({
    tag: 'ui-t07-tab-pred',
    initialPrefs: { promptSuggestions: true },
  });
  registerTeardown(page, () => srv.stop());

  const ws = srv.createWorkspace('r363-t07-ws', { initGit: true });
  const sess = srv.seedSession(ws, {
    title: 'T07空框Tab预测建议验证',
    turns: [{ q: '初始化会话', a: 'T07_INIT_READY' }],
  });

  const SUG_TAB = '请运行全部验收测试并总结失败原因';
  const SUG_ESC = '请检查侧栏批量归档接口的错误码';
  const SUG_CLICK = '请整理本次改动的变更清单';

  srv.writeScript('t07-sug-tab', {
    steps: [{ say: 'T07_ROUND_1_DONE' }],
    promptSuggestion: SUG_TAB,
    promptSuggestionDelayMs: 100,
  });
  srv.writeScript('t07-sug-esc', {
    steps: [{ say: 'T07_ROUND_2_DONE' }],
    promptSuggestion: SUG_ESC,
    promptSuggestionDelayMs: 100,
  });
  srv.writeScript('t07-sug-click', {
    steps: [{ say: 'T07_ROUND_3_DONE' }],
    promptSuggestion: SUG_CLICK,
    promptSuggestionDelayMs: 100,
  });

  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'T07_INIT_READY' });

  let chatPostCount = 0;
  let stopPostCount = 0;
  page.on('request', (req) => {
    if (req.method() === 'POST' && /\/api\/chat(?:\?|$)/.test(req.url())) chatPostCount += 1;
    if (req.method() === 'POST' && /\/api\/chat\/[^/]+\/stop(?:\?|$)/.test(req.url())) stopPostCount += 1;
  });

  // ── ① 触发第一条预测建议：校验 Tab 轻提示、长按 repeat 不触发、单按 Tab 填入末尾且绝不自动发送 ──
  await sendMessageInScope(page, '第一轮 R363_SCRIPT:t07-sug-tab');
  await expect(page.getByText('T07_ROUND_1_DONE').first()).toBeVisible({ timeout: 20_000 });

  const pill1 = suggestionPillOf(page, SUG_TAB);
  await expect(pill1, '回合结束后底部须展示预测建议胶囊').toBeVisible({ timeout: 15_000 });

  // 预测建议胶囊内须可见紧凑的 Tab 键轻提示
  const pill1Region = page.locator('[data-cgui="composer"]').locator('..').filter({ hasText: SUG_TAB }).first();
  await expect(pill1Region, '预测建议胶囊区域须展示紧凑的 Tab 键轻提示').toContainText(/\bTab\b/i, { timeout: 5_000 });

  const input = composerInputOf(page);
  await input.click();
  await expect(input).toHaveValue('');
  const postsBeforeTab = chatPostCount;

  // 模拟长按重复触发（repeat: true）-> 必须忽略，既不填入也不收起胶囊
  await input.evaluate((el) => {
    const ev = new KeyboardEvent('keydown', { key: 'Tab', code: 'Tab', repeat: true, bubbles: true, cancelable: true });
    el.dispatchEvent(ev);
  });
  await page.waitForTimeout(120);
  await expect(input, '长按 repeat Tab 不得误触发接纳预测').toHaveValue('');
  await expect(pill1, '长按 repeat Tab 后预测胶囊须保持可见').toBeVisible();

  // 单次正常按下 Tab -> 阻止焦点移出、全文填入输入框、光标位于末尾、胶囊收起、保持聚焦且绝不自动发送
  await page.keyboard.press('Tab');
  await expect(input, '空框单按 Tab 须将预测建议全文填入输入框').toHaveValue(SUG_TAB, { timeout: 5_000 });
  await expect(pill1, '接纳预测建议后胶囊须立即收起').toBeHidden({ timeout: 5_000 });

  const focusAndCaret = await input.evaluate((el) => ({
    focused: document.activeElement === el,
    start: el.selectionStart,
    end: el.selectionEnd,
    len: el.value.length,
  }));
  expect(focusAndCaret.focused, '按 Tab 接纳后须阻止焦点移出并保持输入框聚焦').toBe(true);
  expect(focusAndCaret.start, '光标须位于填入文本末尾').toBe(SUG_TAB.length);
  expect(focusAndCaret.end, '选区结束须位于填入文本末尾').toBe(SUG_TAB.length);

  await page.waitForTimeout(350);
  expect(chatPostCount, '空框按 Tab 接纳预测建议绝不得自动发送 POST /api/chat').toBe(postsBeforeTab);

  // ── ② 触发第二条预测建议：空框按 Esc 立即忽略胶囊、不触发全局停止，且后续 Tab 恢复常规焦点切换 ──
  await input.fill('');
  await sendMessageInScope(page, '第二轮 R363_SCRIPT:t07-sug-esc');
  await expect(page.getByText('T07_ROUND_2_DONE').first()).toBeVisible({ timeout: 20_000 });

  const pill2 = suggestionPillOf(page, SUG_ESC);
  await expect(pill2, '第二轮结束后须展示新预测建议胶囊').toBeVisible({ timeout: 15_000 });
  await input.click();
  await expect(input).toHaveValue('');
  const stopsBeforeEsc = stopPostCount;

  await page.keyboard.press('Escape');
  await expect(pill2, '空框按 Esc 须立即忽略并关闭预测建议胶囊').toBeHidden({ timeout: 5_000 });
  await expect(input, '按 Esc 忽略后输入框须仍为空').toHaveValue('');
  await page.waitForTimeout(200);
  expect(stopPostCount, '空框按 Esc 关闭预测胶囊绝不得误触发全局停止').toBe(stopsBeforeEsc);

  // 胶囊关闭后，再次按 Tab 须恢复浏览器常规焦点移动（焦点移出 textarea 且不填入旧预测）
  await input.click();
  await page.keyboard.press('Tab');
  await page.waitForTimeout(100);
  await expect(input, '关闭预测后按 Tab 不得填入已忽略的建议').toHaveValue('');
  const stillFocusedAfterNormalTab = await input.evaluate((el) => document.activeElement === el);
  expect(stillFocusedAfterNormalTab, '预测胶囊关闭后按 Tab 须恢复常规焦点切换离开输入框').toBe(false);

  // ── ③ 原有点击直接发送行为保留验证 ──
  await sendMessageInScope(page, '第三轮 R363_SCRIPT:t07-sug-click');
  await expect(page.getByText('T07_ROUND_3_DONE').first()).toBeVisible({ timeout: 20_000 });

  const pill3 = suggestionPillOf(page, SUG_CLICK);
  await expect(pill3, '第三轮结束后须展示预测建议胶囊').toBeVisible({ timeout: 15_000 });
  const postsBeforeClick = chatPostCount;
  await pill3.click();
  await expect.poll(() => chatPostCount, { timeout: 10_000, message: '点击预测建议胶囊须保留原有直接发送行为' }).toBeGreaterThan(postsBeforeClick);
});

test('T08 [B02] 非空（含单空格）、Shift+Tab、斜杠命令菜单、@引用面板及 IME 组字态下 Tab 零冲突', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));
  ensureFrontendBuilt();

  const srv = await startIsolatedServer({
    tag: 'ui-t08-tab-noconflict',
    initialPrefs: { promptSuggestions: true },
  });
  registerTeardown(page, () => srv.stop());

  const ws = srv.createWorkspace('r363-t08-ws', { initGit: true });
  const sess = srv.seedSession(ws, {
    title: 'T08Tab零冲突矩阵验证',
    turns: [{ q: '准备测试', a: 'T08_INIT_READY' }],
  });

  const SUG = '绝不可被误填入的预测建议文本R363';
  srv.writeScript('t08-sug', {
    steps: [{ say: 'T08_TURN_READY' }],
    promptSuggestion: SUG,
    promptSuggestionDelayMs: 100,
  });

  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'T08_INIT_READY' });

  await sendMessageInScope(page, '生成建议 R363_SCRIPT:t08-sug');
  await expect(page.getByText('T08_TURN_READY').first()).toBeVisible({ timeout: 20_000 });
  const pill = suggestionPillOf(page, SUG);
  await expect(pill, '前置：底部须展示预测建议胶囊').toBeVisible({ timeout: 15_000 });

  const input = composerInputOf(page);

  // ① 输入框已有 1 个普通字符时按 Tab -> 绝不误填入预测建议
  await input.click();
  await input.fill('a');
  await page.keyboard.press('Tab');
  await page.waitForTimeout(100);
  expect(await input.inputValue(), '已有普通字符时按 Tab 严禁把预测建议填入输入框').not.toContain(SUG);
  await expect(pill, '非空状态按 Tab 不得消费预测建议胶囊').toBeVisible();

  // ② 输入框仅有 1 个空格字符时按 Tab -> 严格非空，绝不误填入预测建议
  await input.click();
  await input.fill(' ');
  await page.keyboard.press('Tab');
  await page.waitForTimeout(100);
  expect(await input.inputValue(), '输入框仅含空格时仍属非空，按 Tab 严禁误填入预测建议').not.toContain(SUG);
  await expect(pill, '含空格状态按 Tab 不得消费预测建议胶囊').toBeVisible();

  // ③ 空框按 Shift+Tab -> 不劫持为接纳预测建议
  await input.click();
  await input.fill('');
  await page.keyboard.press('Shift+Tab');
  await page.waitForTimeout(120);
  expect(await input.inputValue(), '空框按 Shift+Tab 严禁误接纳预测建议').not.toContain(SUG);
  await expect(pill, '空框按 Shift+Tab 不得收起预测建议胶囊').toBeVisible();

  // ④ 输入 '/' 展开斜杠命令菜单后按 Tab -> 不误填入预测建议，斜杠菜单正常响应
  await input.click();
  await input.fill('');
  await input.type('/');
  await page.waitForTimeout(250);
  await page.keyboard.press('Tab');
  await page.waitForTimeout(120);
  expect(await input.inputValue(), '斜杠命令菜单展开时按 Tab 严禁误填入预测建议').not.toContain(SUG);

  // ⑤ 输入 '@' 展开引用面板后按 Tab -> 不误填入预测建议，引用面板正常响应
  await input.click();
  await input.fill('');
  await input.type('@');
  await page.waitForTimeout(300);
  await page.keyboard.press('Tab');
  await page.waitForTimeout(120);
  expect(await input.inputValue(), '@ 引用面板展开时按 Tab 严禁误填入预测建议').not.toContain(SUG);

  // ⑥ 空框在中文 IME 组字 / 上屏确认态（isComposing: true / keyCode: 229 / Process）按 Tab -> 严禁劫持或中断输入法
  await input.click();
  await input.fill('');
  await expect(pill, '测试 IME 前预测建议胶囊须仍可见').toBeVisible();
  await dispatchImeTab(input);
  await page.waitForTimeout(120);
  await expect(input, 'IME 组字态按 Tab 严禁将预测建议填入输入框').toHaveValue('');
  await expect(pill, 'IME 组字态按 Tab 不得消费预测建议胶囊').toBeVisible();
});
