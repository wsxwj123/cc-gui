// r344 纯黑盒验收（Playwright UI 一）：设置开关同步、卡片元信息与超长指令展开、批准/改模/跟随默认/fork 锁定/带意见拒绝与 IME 防误触
// 覆盖：T01(B1)、T05(B5)、T06(B6)、T07(B7)、T08(B8)、T09(B9)、T10(B10)
// 依据：.devflow/r344-subagent-spawn-approval-接口.md（§1–§2, §3 B1/B5–B10）
import crypto from 'node:crypto';
import {
  WIN_SDK_FAKE_CLI_SKIP,
  createIsolatedServer,
  startMockUpstream,
  uniq,
  waitFor,
} from './helpers/harness.mjs';
import {
  test,
  expect,
  assertDistBuilt,
  prepareApp,
  openSettingsSessionTab,
  openSeededSession,
  sendChatMessage,
  selectTierOption,
  selectFollowDefaultOption,
} from './helpers/ui-helpers.mjs';

test.beforeAll(() => {
  assertDistBuilt();
});

test('T01 [B1·开关默认与读写] 全新环境默认关闭、保存失败提示、点击开启与重新关闭持久化及多标签页实时同步', async ({ page, context }) => {
  const inst = await createIsolatedServer('ui-t01', { omitPrefsFile: true });
  try {
    // 1) 全新环境 HTTP GET 契约 (r358 默认关闭)
    const g0 = await inst.api('GET', '/api/prefs/subagent-spawn-approval');
    expect(g0.status).toBe(200);
    expect(g0.body).toEqual({ enabled: false });
    expect(String(g0.headers['cache-control'] || '')).toMatch(/no-store/i);
    expect(String(g0.headers.pragma || '')).toMatch(/no-cache/i);

    // 2) 打开标签页 1 与标签页 2 的「设置 → 会话」
    await prepareApp(page, inst.baseURL);
    const sec1 = await openSettingsSessionTab(page);
    const toggle1 = sec1.getByTestId('subagent-spawn-approval-toggle');
    await expect(toggle1).toBeVisible();
    await expect(toggle1).toHaveAttribute('role', 'switch');
    await expect(toggle1).toHaveAttribute('aria-checked', 'false');
    expect(await sec1.innerText()).toMatch(/派子代理前先询问我/);

    const page2 = await context.newPage();
    try {
      await prepareApp(page2, inst.baseURL);
      const sec2 = await openSettingsSessionTab(page2);
      const toggle2 = sec2.getByTestId('subagent-spawn-approval-toggle');
      await expect(toggle2).toHaveAttribute('aria-checked', 'false');

      // 3) 模拟一次保存失败，验证 subagent-spawn-approval-error 行内提示展示且状态回滚保持 false
      let failedOnce = false;
      await page.route('**/api/prefs/subagent-spawn-approval', (route) => {
        if (route.request().method() === 'PUT' && !failedOnce) {
          failedOnce = true;
          return route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ ok: false, code: 'STORAGE_WRITE_FAILED', error: '模拟偏好写盘失败' }),
          });
        }
        return route.continue();
      });
      await toggle1.click();
      await expect(sec1.getByTestId('subagent-spawn-approval-error')).toBeVisible({ timeout: 8_000 });
      await expect(toggle1).toHaveAttribute('aria-checked', 'false');

      // 4) 真实点击开启：发 PUT { enabled: true } 返回 200，标签页 2 实时同步开启，刷新双页均保持开启
      const putOnP = page.waitForResponse((r) =>
        r.url().includes('/api/prefs/subagent-spawn-approval') && r.request().method() === 'PUT',
      );
      await toggle1.click();
      const putOn = await putOnP;
      expect(putOn.status()).toBe(200);
      expect(await putOn.json()).toEqual({ ok: true, enabled: true });

      await expect(toggle1).toHaveAttribute('aria-checked', 'true', { timeout: 8_000 });
      await expect(toggle2, '另一标签页应通过 WS 实时同步为开启').toHaveAttribute('aria-checked', 'true', { timeout: 10_000 });

      await page.reload({ waitUntil: 'domcontentloaded' });
      const sec1AfterOn = await openSettingsSessionTab(page);
      await expect(sec1AfterOn.getByTestId('subagent-spawn-approval-toggle')).toHaveAttribute('aria-checked', 'true');

      await page2.reload({ waitUntil: 'domcontentloaded' });
      const sec2AfterOn = await openSettingsSessionTab(page2);
      await expect(sec2AfterOn.getByTestId('subagent-spawn-approval-toggle')).toHaveAttribute('aria-checked', 'true');

      // 5) 再次点击关闭：发 PUT { enabled: false } 返回 200，多标签页与刷新均同步为关闭
      const putOffP = page.waitForResponse((r) =>
        r.url().includes('/api/prefs/subagent-spawn-approval') && r.request().method() === 'PUT',
      );
      await sec1AfterOn.getByTestId('subagent-spawn-approval-toggle').click();
      const putOff = await putOffP;
      expect(putOff.status()).toBe(200);
      expect(await putOff.json()).toEqual({ ok: true, enabled: false });

      await expect(sec1AfterOn.getByTestId('subagent-spawn-approval-toggle')).toHaveAttribute('aria-checked', 'false', { timeout: 8_000 });
      await expect(sec2AfterOn.getByTestId('subagent-spawn-approval-toggle'), '重新关闭后另一标签页实时同步').toHaveAttribute('aria-checked', 'false', { timeout: 10_000 });

      await page.reload({ waitUntil: 'domcontentloaded' });
      const sec1AfterOff = await openSettingsSessionTab(page);
      await expect(sec1AfterOff.getByTestId('subagent-spawn-approval-toggle')).toHaveAttribute('aria-checked', 'false');
      expect((await inst.api('GET', '/api/prefs/subagent-spawn-approval')).body).toEqual({ enabled: false });
    } finally {
      await page2.close();
    }
  } finally {
    await inst.stop();
  }
});

test('T05 [B5·卡片信息、默认形态、嵌套标识与超长指令展开] 显式标签、默认后台标签、嵌套子代理标签及 >32768 字符截断展示与 toolInput 去重', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));
  const inst = await createIsolatedServer('ui-t05', { initialPrefsRaw: `${JSON.stringify({ subagentSpawnApproval: true })}\n` });
  try {
    const sid = crypto.randomUUID();
    const title = `R344_T05_${uniq()}`;
    inst.seedSession(sid, title);

    const longMarkerHead = 'R344_LONG_HEAD_';
    const longMarkerTail = '_R344_SHOULD_BE_TRUNCATED_TAIL';
    const longPrompt = longMarkerHead + 'A'.repeat(35_000) + longMarkerTail;
    const totalLen = longPrompt.length; // > 32768

    inst.writeScript('t05-cards', [
      // ① 显式后台 + worktree + effort: high
      {
        toolCall: {
          id: `toolu_t05_1_${uniq()}`,
          name: 'Agent',
          input: {
            subagent_type: 'Explore',
            description: '场景一：全属性子代理',
            prompt: '检查全部模块并生成摘要',
            run_in_background: true,
            isolation: 'worktree',
            effort: 'high',
            model: 'sonnet',
          },
        },
      },
      // ② 省略 run_in_background → 后台运行（默认）
      {
        toolCall: {
          id: `toolu_t05_2_${uniq()}`,
          name: 'Agent',
          input: {
            subagent_type: 'general-purpose',
            description: '场景二：省略后台参数',
            prompt: '默认后台模式执行分析',
          },
        },
      },
      // ③ 子代理嵌套调用 Agent → 嵌套子代理标签
      {
        toolCall: {
          id: `toolu_t05_3_${uniq()}`,
          name: 'Agent',
          agentId: 'subagent-parent-r344-99',
          input: {
            subagent_type: 'Explore',
            description: '场景三：嵌套派生孙子代理',
            prompt: '嵌套子任务指令',
            run_in_background: false,
          },
        },
      },
      // ④ 超长 prompt (>32,768 字符)
      {
        toolCall: {
          id: `toolu_t05_4_${uniq()}`,
          name: 'Agent',
          input: {
            subagent_type: 'general-purpose',
            description: '场景四：超长指令截断验证',
            prompt: longPrompt,
          },
        },
      },
      { say: 'T05_ALL_CARDS_CHECKED' },
    ]);

    await prepareApp(page, inst.baseURL);
    await openSeededSession(page, title);
    await sendChatMessage(page, '开始验证卡片信息 R344_SCRIPT:t05-cards');

    const card = page.getByTestId('subagent-spawn-card');
    const item = card.getByTestId('subagent-spawn-item').first();

    // ① 校验全属性卡片
    await expect(card).toBeVisible({ timeout: 15_000 });
    await expect(item.getByTestId('subagent-description')).toContainText('场景一：全属性子代理');
    await expect(item.getByTestId('subagent-type-badge')).toContainText('Explore');
    const tags1 = await item.getByTestId('subagent-runtime-tags').innerText();
    expect(tags1).toContain('后台运行');
    expect(tags1).toContain('隔离工作树');
    expect(tags1).toMatch(/推理[：:]\s*high/i);
    await item.getByTestId('subagent-reject').click();

    // ② 校验省略 run_in_background
    await expect(item.getByTestId('subagent-description')).toContainText('场景二：省略后台参数', { timeout: 12_000 });
    const tags2 = await item.getByTestId('subagent-runtime-tags').innerText();
    expect(tags2).toContain('后台运行（默认）');
    await item.getByTestId('subagent-reject').click();

    // ③ 校验嵌套子代理标识
    await expect(item.getByTestId('subagent-description')).toContainText('场景三：嵌套派生孙子代理', { timeout: 12_000 });
    const pend3 = await inst.getPendingPermissions();
    const card3 = pend3.find((p) => p.kind === 'subagent_spawn');
    expect(card3?.subagentMeta?.nestedParentAgentId).toBeTruthy();
    const tags3 = await item.getByTestId('subagent-runtime-tags').innerText();
    expect(tags3).toContain('嵌套子代理');
    await item.getByTestId('subagent-reject').click();

    // ④ 校验超长 prompt 截断、toolInput 不重复带 prompt 及点击展开
    await expect(item.getByTestId('subagent-description')).toContainText('场景四：超长指令截断验证', { timeout: 12_000 });
    const pend4 = await inst.getPendingPermissions();
    const card4 = pend4.find((p) => p.kind === 'subagent_spawn');
    expect(card4).toBeTruthy();
    expect(Object.prototype.hasOwnProperty.call(card4.toolInput || {}, 'prompt')).toBe(false);
    expect(card4.subagentMeta?.promptTruncated).toBe(true);
    expect(card4.subagentMeta?.promptTotalChars).toBe(totalLen);
    expect(card4.subagentMeta?.prompt?.length).toBeLessThanOrEqual(32_768);

    const toggleBtn = item.getByTestId('subagent-prompt-toggle');
    await expect(toggleBtn).toBeVisible();
    await toggleBtn.click();
    const fullBox = item.getByTestId('subagent-prompt-full');
    await expect(fullBox).toBeVisible({ timeout: 8_000 });
    const fullText = await fullBox.innerText();
    expect(fullText).toContain(longMarkerHead);
    expect(fullText).not.toContain(longMarkerTail);
    const cardText4 = await item.innerText();
    expect(cardText4).toMatch(new RegExp(`${totalLen}|${totalLen.toLocaleString('en-US')}`));

    // 再点一次可收起并拒绝收尾
    await toggleBtn.click();
    await expect(fullBox).toBeHidden();
    await item.getByTestId('subagent-reject').click();
    await expect(card).toBeHidden({ timeout: 10_000 });
  } finally {
    await inst.stop();
  }
});

test('T06 [B6·批准原样派出] 单卡点击批准按钮与非输入框焦点按 Enter 均撤卡并按原指定模型执行回传主会话', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));
  const inst = await createIsolatedServer('ui-t06', { initialPrefsRaw: `${JSON.stringify({ subagentSpawnApproval: true })}\n` });
  try {
    const sid = crypto.randomUUID();
    const title = `R344_T06_${uniq()}`;
    inst.seedSession(sid, title);

    const tid1 = `toolu_t06_click_${uniq()}`;
    const tid2 = `toolu_t06_enter_${uniq()}`;
    inst.writeScript('t06-approve', [
      {
        toolCall: {
          id: tid1,
          name: 'Agent',
          input: { subagent_type: 'Explore', description: '点击按钮批准测试', prompt: '执行点击批准', model: 'haiku' },
          okOutput: 'SUBAGENT_RESULT_CLICK_OK',
        },
        echoOutcome: true,
      },
      {
        toolCall: {
          id: tid2,
          name: 'Agent',
          input: { subagent_type: 'Explore', description: 'Enter 快捷键批准测试', prompt: '执行快捷键批准', model: 'sonnet' },
          okOutput: 'SUBAGENT_RESULT_ENTER_OK',
        },
        echoOutcome: true,
      },
      { say: 'T06_BOTH_APPROVED_DONE' },
    ]);

    await prepareApp(page, inst.baseURL);
    await openSeededSession(page, title);
    await sendChatMessage(page, '验证批准原样派出 R344_SCRIPT:t06-approve');

    const card = page.getByTestId('subagent-spawn-card');
    await expect(card).toBeVisible({ timeout: 15_000 });
    await expect(card.getByTestId('subagent-description')).toContainText('点击按钮批准测试');
    await card.getByTestId('subagent-approve').click();

    const started1 = await waitFor(
      () => inst.readCliLogs().find((r) => r.kind === 'subagent_started' && r.toolUseId === tid1),
      10_000,
    );
    expect(started1?.requestedModel).toBe('haiku');
    expect(started1?.resolvedModel).toMatch(/haiku/i);

    // 第 2 张卡：确保焦点不在输入框内后按 Enter 快捷键批准
    await expect(card.getByTestId('subagent-description')).toContainText('Enter 快捷键批准测试', { timeout: 12_000 });
    await page.evaluate(() => {
      if (document.activeElement && typeof document.activeElement.blur === 'function') {
        document.activeElement.blur();
      }
      document.body.focus?.();
    });
    await page.keyboard.press('Enter');
    await expect(card).toBeHidden({ timeout: 10_000 });

    const started2 = await waitFor(
      () => inst.readCliLogs().find((r) => r.kind === 'subagent_started' && r.toolUseId === tid2),
      10_000,
    );
    expect(started2?.requestedModel).toBe('sonnet');
    expect(started2?.resolvedModel).toMatch(/sonnet/i);

    const msgList = page.locator('[data-cgui="message-list"]').first();
    await expect(msgList).toContainText('SUBAGENT_RESULT_CLICK_OK', { timeout: 15_000 });
    await expect(msgList).toContainText('SUBAGENT_RESULT_ENTER_OK', { timeout: 15_000 });
    await expect(msgList).toContainText('T06_BOTH_APPROVED_DONE', { timeout: 15_000 });
  } finally {
    await inst.stop();
  }
});

test('T07 [B7·卡上切换模型档位] AI 请求 haiku 改选 opus 批准，接口传 subagentModel:"opus" 且第三方 tier 映射上游模型切为 Opus 映射模型', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));
  const upstream = await startMockUpstream();
  const inst = await createIsolatedServer('ui-t07', { initialPrefsRaw: `${JSON.stringify({ subagentSpawnApproval: true })}\n` });
  try {
    // 配置带 tierModels 映射的第三方 Anthropic 服务商并切换
    const created = await inst.api('POST', '/api/custom-providers', {
      name: 'R344-Tier-Provider',
      type: 'anthropic',
      baseURL: upstream.baseURL,
      apiKey: 'sk-r344-tier-test-key',
      models: ['tp-sonnet-r344', 'tp-opus-r344', 'tp-haiku-r344'],
      defaultModel: 'tp-sonnet-r344',
      tierModels: {
        sonnet: 'tp-sonnet-r344',
        opus: 'tp-opus-r344',
        haiku: 'tp-haiku-r344',
      },
    });
    expect(created.status).toBe(200);
    const providerId = created.body?.provider?.id || created.body?.id;
    expect(providerId).toBeTruthy();
    const sw = await inst.api('POST', '/api/provider/switch', { id: providerId, model: 'tp-sonnet-r344' });
    expect(sw.status).toBe(200);

    const sid = crypto.randomUUID();
    const title = `R344_T07_${uniq()}`;
    inst.seedSession(sid, title);
    const tid = `toolu_t07_tier_${uniq()}`;
    inst.writeScript('t07-switch-opus', [
      {
        toolCall: {
          id: tid,
          name: 'Agent',
          input: { subagent_type: 'Explore', description: 'haiku 改选 opus 验证', prompt: '深度分析架构', model: 'haiku' },
        },
        echoOutcome: true,
      },
      { say: 'T07_SWITCH_DONE' },
    ]);

    const respondBodies = [];
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().includes('/api/permissions/respond/')) {
        try { respondBodies.push(req.postDataJSON()); } catch {}
      }
    });

    await prepareApp(page, inst.baseURL);
    await openSeededSession(page, title);
    await sendChatMessage(page, '验证卡上切换模型档位 R344_SCRIPT:t07-switch-opus');

    const card = page.getByTestId('subagent-spawn-card');
    await expect(card).toBeVisible({ timeout: 15_000 });
    const select = card.getByTestId('subagent-model-select');
    await expect(select).toBeVisible();
    await expect(select).toBeEnabled();

    await selectTierOption(select, 'opus');
    await card.getByTestId('subagent-approve').click();
    await expect(card).toBeHidden({ timeout: 10_000 });

    const started = await waitFor(
      () => inst.readCliLogs().find((r) => r.kind === 'subagent_started' && r.toolUseId === tid),
      10_000,
    );
    expect(started, '批准后子代理必须启动').toBeTruthy();
    expect(respondBodies.some((b) => b?.decision === 'allow' && b?.subagentModel === 'opus')).toBe(true);
    expect(started.requestedModel).toBe('opus');
    expect(started.resolvedModel).toBe('tp-opus-r344');

    const upReqs = await waitFor(() => {
      const list = upstream.subagentRequests();
      return list.length > 0 ? list : null;
    }, 8_000);
    expect(upReqs, '第三方代理上游应收到子代理实际请求').toBeTruthy();
    expect(upReqs[upReqs.length - 1].body?.model).toBe('tp-opus-r344');
    expect(upReqs[upReqs.length - 1].body?.model).not.toMatch(/haiku/i);
  } finally {
    await inst.stop();
    await upstream.close();
  }
});

test('T08 [B8·改为跟随默认] 主会话模型为 A，AI 请求 haiku 在下拉选单改选跟随默认后批准，接口传 subagentModel:null 且子代理继承主会话模型 A', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));
  const upstream = await startMockUpstream();
  const mainModelA = 'claude-opus-4-6';
  const inst = await createIsolatedServer('ui-t08', {
    initialPrefsRaw: `${JSON.stringify({ subagentSpawnApproval: true })}\n`,
    initialSettings: { model: mainModelA, env: {} },
    cliConfig: { upstreamBaseURL: upstream.baseURL },
  });
  try {
    const sid = crypto.randomUUID();
    const title = `R344_T08_${uniq()}`;
    inst.seedSession(sid, title);
    const tid = `toolu_t08_default_${uniq()}`;
    inst.writeScript('t08-follow-default', [
      {
        toolCall: {
          id: tid,
          name: 'Agent',
          input: { subagent_type: 'Explore', description: '改选跟随默认测试', prompt: '跟随主会话模型', model: 'haiku' },
        },
        echoOutcome: true,
      },
      { say: 'T08_DEFAULT_DONE' },
    ]);

    const respondBodies = [];
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().includes('/api/permissions/respond/')) {
        try { respondBodies.push(req.postDataJSON()); } catch {}
      }
    });

    await prepareApp(page, inst.baseURL);
    await openSeededSession(page, title);
    await sendChatMessage(page, '验证跟随默认 R344_SCRIPT:t08-follow-default');

    const card = page.getByTestId('subagent-spawn-card');
    await expect(card).toBeVisible({ timeout: 15_000 });
    const select = card.getByTestId('subagent-model-select');
    await expect(select).toBeEnabled();

    await selectFollowDefaultOption(select);
    await card.getByTestId('subagent-approve').click();
    await expect(card).toBeHidden({ timeout: 10_000 });

    const started = await waitFor(
      () => inst.readCliLogs().find((r) => r.kind === 'subagent_started' && r.toolUseId === tid),
      10_000,
    );
    expect(started).toBeTruthy();
    expect(
      respondBodies.some((b) => b?.decision === 'allow' && (b?.subagentModel === null || b?.subagentModel === '')),
      `应向审批接口发送 subagentModel: null，实际: ${JSON.stringify(respondBodies)}`,
    ).toBe(true);
    expect(started.requestedModel === undefined || started.requestedModel === null || started.requestedModel === '').toBe(true);
    expect(started.resolvedModel).toBe(mainModelA);

    const upReqs = upstream.subagentRequests();
    expect(upReqs.length).toBeGreaterThanOrEqual(1);
    expect(upReqs[upReqs.length - 1].body?.model).toBe(mainModelA);
  } finally {
    await inst.stop();
    await upstream.close();
  }
});

test('T09 [B9·fork 模型锁定与 API 契约] fork 卡片下拉禁用并显示锁定提示，API 强传 subagentModel:"opus" 返 200 但忽略覆写继承主会话模型', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));
  const upstream = await startMockUpstream();
  const mainModel = 'claude-sonnet-4-6';
  const inst = await createIsolatedServer('ui-t09', {
    initialPrefsRaw: `${JSON.stringify({ subagentSpawnApproval: true })}\n`,
    initialSettings: { model: mainModel, env: {} },
    cliConfig: { upstreamBaseURL: upstream.baseURL },
  });
  try {
    const sid = crypto.randomUUID();
    const title = `R344_T09_${uniq()}`;
    inst.seedSession(sid, title);
    const tid = `toolu_t09_fork_${uniq()}`;
    inst.writeScript('t09-fork', [
      {
        toolCall: {
          id: tid,
          name: 'Agent',
          input: { subagent_type: 'fork', description: '分叉子代理锁定校验', prompt: '继承当前上下文执行' },
        },
        echoOutcome: true,
      },
      { say: 'T09_FORK_DONE' },
    ]);

    await prepareApp(page, inst.baseURL);
    await openSeededSession(page, title);
    await sendChatMessage(page, '验证 fork 模型锁定 R344_SCRIPT:t09-fork');

    const card = page.getByTestId('subagent-spawn-card');
    await expect(card).toBeVisible({ timeout: 15_000 });
    await expect(card.getByTestId('subagent-type-badge')).toContainText(/fork/i);
    await expect(card.getByTestId('subagent-model-select')).toBeDisabled();
    await expect(card.getByTestId('subagent-model-locked-note')).toBeVisible();

    const pend = await inst.getPendingPermissions();
    const forkCard = pend.find((p) => p.kind === 'subagent_spawn' && p.sessionId === sid);
    expect(forkCard).toBeTruthy();
    expect(forkCard.subagentMeta?.modelEditable).toBe(false);

    // ② 直接通过公开 API 传合法 subagentModel: "opus" 批准 → 返 200 但忽略模型覆写
    const resp = await inst.respondPermission(
      forkCard.id,
      { decision: 'allow', userConfirmed: true, subagentModel: 'opus' },
      { nonce: forkCard.nonce },
    );
    expect(resp.status).toBe(200);
    expect(resp.body).toEqual({ ok: true });
    await expect(card).toBeHidden({ timeout: 10_000 });

    const started = await waitFor(
      () => inst.readCliLogs().find((r) => r.kind === 'subagent_started' && r.toolUseId === tid),
      10_000,
    );
    expect(started).toBeTruthy();
    expect(started.requestedModel, '服务端不得向 fork 子代理覆写 model:"opus"').not.toBe('opus');
    expect(started.resolvedModel).toBe(mainModel);
    expect(upstream.subagentRequests()[0]?.body?.model).toBe(mainModel);
  } finally {
    await inst.stop();
    await upstream.close();
  }
});

test('T10 [B10·拒绝并附修改意见、IME 防误触与空意见归一] 组字 Enter 不提交、Esc 收起、快捷键/按钮带意见拒绝与纯空白归一无空尾部', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));
  const inst = await createIsolatedServer('ui-t10', { initialPrefsRaw: `${JSON.stringify({ subagentSpawnApproval: true })}\n` });
  try {
    const sid = crypto.randomUUID();
    const title = `R344_T10_${uniq()}`;
    inst.seedSession(sid, title);

    const tid1 = `toolu_t10_reason_${uniq()}`;
    const tid2 = `toolu_t10_blank_${uniq()}`;
    const feedbackText = '请先只读核对接口字段，不要改动数据库迁移文件';

    inst.writeScript('t10-reject', [
      {
        toolCall: {
          id: tid1,
          name: 'Agent',
          input: { subagent_type: 'Explore', description: '附修改意见拒绝验证', prompt: '待拒绝任务一' },
        },
        echoOutcome: true,
      },
      {
        toolCall: {
          id: tid2,
          name: 'Agent',
          input: { subagent_type: 'Explore', description: '纯空白拒绝归一验证', prompt: '待拒绝任务二' },
        },
        echoOutcome: true,
      },
      { say: 'T10_REJECT_DONE' },
    ]);

    let respondCount = 0;
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().includes('/api/permissions/respond/')) respondCount += 1;
    });

    await prepareApp(page, inst.baseURL);
    await openSeededSession(page, title);
    await sendChatMessage(page, '验证带意见拒绝 R344_SCRIPT:t10-reject');

    const card = page.getByTestId('subagent-spawn-card');
    await expect(card).toBeVisible({ timeout: 15_000 });
    await expect(card.getByTestId('subagent-description')).toContainText('附修改意见拒绝验证');

    // ① 展开意见框 → 验证中文 IME 组字 Enter 不误提交
    await card.getByTestId('subagent-reject-with-reason-toggle').click();
    const reasonInput = card.getByTestId('subagent-reject-reason');
    await expect(reasonInput).toBeVisible();
    await reasonInput.click();
    await reasonInput.fill('正在组字测试');

    await reasonInput.evaluate((el) => {
      el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '测试' }));
      const ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'isComposing', { get: () => true });
      Object.defineProperty(ev, 'keyCode', { get: () => 229 });
      el.dispatchEvent(ev);
      el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '测试' }));
    });
    await page.waitForTimeout(250);
    expect(respondCount, 'IME 组字态按 Enter 绝不可误提交拒绝').toBe(0);
    await expect(reasonInput).toBeVisible();

    // 验证 Esc 收起意见框
    await reasonInput.press('Escape');
    await expect(reasonInput, '按 Esc 应收起修改意见输入框').toBeHidden({ timeout: 6_000 });

    // 重新展开，填入修改意见后使用 ⌘/Ctrl+Enter 提交
    await card.getByTestId('subagent-reject-with-reason-toggle').click();
    await expect(reasonInput).toBeVisible();
    await reasonInput.fill(feedbackText);
    await reasonInput.press(process.platform === 'darwin' ? 'Meta+Enter' : 'Control+Enter');

    const out1 = await waitFor(
      () => inst.readCliLogs().find((r) => r.kind === 'tool_outcome' && r.toolUseId === tid1),
      10_000,
    );
    expect(out1, '第 1 张卡拒绝后应回传结果').toBeTruthy();
    expect(out1.outcome).toMatch(/denied/i);
    expect(String(out1.reason || '')).toContain(feedbackText);
    expect(inst.readCliLogs().some((r) => r.kind === 'subagent_started' && r.toolUseId === tid1)).toBe(false);

    // ② 第 2 张卡：仅填纯空白点 subagent-reject-submit → 归一为无意见普通拒绝，无空「修改意见：」尾部
    await expect(card.getByTestId('subagent-description')).toContainText('纯空白拒绝归一验证', { timeout: 12_000 });
    await card.getByTestId('subagent-reject-with-reason-toggle').click();
    await expect(reasonInput).toBeVisible();
    await reasonInput.fill('   \t \n   ');
    await card.getByTestId('subagent-reject-submit').click();
    await expect(card).toBeHidden({ timeout: 10_000 });

    const out2 = await waitFor(
      () => inst.readCliLogs().find((r) => r.kind === 'tool_outcome' && r.toolUseId === tid2),
      10_000,
    );
    expect(out2).toBeTruthy();
    expect(out2.outcome).toMatch(/denied/i);
    expect(String(out2.reason || ''), '纯空白意见不得拼接空「修改意见：」尾部').not.toMatch(/修改意见[：:]\s*$/);
    expect(inst.readCliLogs().some((r) => r.kind === 'subagent_started' && r.toolUseId === tid2)).toBe(false);

    const msgList = page.locator('[data-cgui="message-list"]').first();
    await expect(msgList).toContainText(feedbackText, { timeout: 15_000 });
  } finally {
    await inst.stop();
  }
});
