// r358 纯黑盒验收（组 4 · Playwright UI）：开关零闪烁默认关闭、既有配置保留、双页同步重启持久化、公网受限禁用、全设置页无授权超时开关与四类卡无过时文案
// 覆盖：T15(B01 UI + B03 UI)、T16(B04 UI)、T17(B07 UI)、T18(B15)
// 依据：.devflow/r358-perm-notimeout-and-subagent-default-接口.md（§1.4, §2.1 B01/B03/B04/B07, §2.2 B15）
import crypto from 'node:crypto';
import {
  WIN_SDK_FAKE_CLI_SKIP,
  createIsolatedServer,
  openHangingRequest,
  setStrongTunnelPassword,
  startTunnelEdgeProxy,
  uniq,
  waitFor,
} from './helpers/harness.mjs';
import {
  test,
  expect,
  assertDistBuilt,
  bootApp,
  closeSettingsModal,
  openSeededSession,
  openSettingsCategory,
  openSettingsModal,
  openSettingsSubagentSection,
  sendChatMessage,
} from './helpers/ui-helpers.mjs';

test.beforeAll(() => {
  assertDistBuilt();
});

test('T15 [B01/B03 UI·默认关闭零闪烁与既有开启保留] 全新环境挂载起 aria-checked 全程为 false 零闪烁且文案清晰；预置开启态稳定为 true', async ({ page }) => {
  // === 场景 A：全新无 prefs.json → 零闪烁默认关闭 ===
  const instFresh = await createIsolatedServer('ui-t15a', { omitPrefsFile: true });
  try {
    await page.addInitScript(() => {
      window.__r358ToggleStates = [];
      const record = (el) => {
        if (!el || el.getAttribute?.('data-testid') !== 'subagent-spawn-approval-toggle') return;
        const val = el.getAttribute('aria-checked');
        const list = window.__r358ToggleStates;
        if (list[list.length - 1] !== val) list.push(val);
      };
      const obs = new MutationObserver((mutations) => {
        for (const m of mutations) {
          if (m.type === 'attributes') record(m.target);
          for (const n of m.addedNodes || []) {
            if (n.nodeType !== 1) continue;
            record(n);
            n.querySelectorAll?.('[data-testid="subagent-spawn-approval-toggle"]').forEach(record);
          }
        }
      });
      obs.observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-checked'] });
    });

    await bootApp(page, instFresh.baseURL);
    const { section } = await openSettingsSubagentSection(page);
    const toggle = section.getByTestId('subagent-spawn-approval-toggle');
    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveAttribute('role', 'switch');
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await page.waitForTimeout(400);
    await expect(toggle).toHaveAttribute('aria-checked', 'false');

    const observedStates = await page.evaluate(() => window.__r358ToggleStates || []);
    expect(observedStates, '全新环境下开关初始与稳定态全程为 false，绝不可出现先 true 后回落 false 的闪烁').not.toContain('true');

    const sectionText = await section.innerText();
    expect(sectionText, '说明文案应明确默认关闭与开启后弹审批卡').toMatch(/默认关闭|默认不询问/);
    expect(sectionText).toMatch(/开启后|审批/);
  } finally {
    await instFresh.stop();
  }

  // === 场景 B：预置 {"subagentSpawnApproval": true} → 稳定显示 true ===
  const instKeep = await createIsolatedServer('ui-t15b', {
    initialPrefsRaw: `${JSON.stringify({ subagentSpawnApproval: true }, null, 2)}\n`,
  });
  try {
    await bootApp(page, instKeep.baseURL);
    const { section } = await openSettingsSubagentSection(page);
    const toggle = section.getByTestId('subagent-spawn-approval-toggle');
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
  } finally {
    await instKeep.stop();
  }
});

test('T16 [B04 UI·手动开启、双标签页实时同步、刷新重启持久化与重新关闭] 开启拦截弹卡，关闭恢复直派', async ({ page, context }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));
  let inst = await createIsolatedServer('ui-t16', { omitPrefsFile: true });
  const runDir = inst.runDir;
  let page2 = null;
  try {
    const sid = crypto.randomUUID();
    const title = `R358_T16_${uniq()}`;
    inst.seedSession(sid, title);

    await bootApp(page, inst.baseURL);
    const { section: sec1 } = await openSettingsSubagentSection(page);
    const toggle1 = sec1.getByTestId('subagent-spawn-approval-toggle');
    await expect(toggle1).toHaveAttribute('aria-checked', 'false');

    page2 = await context.newPage();
    await bootApp(page2, inst.baseURL);
    const { section: sec2 } = await openSettingsSubagentSection(page2);
    const toggle2 = sec2.getByTestId('subagent-spawn-approval-toggle');
    await expect(toggle2).toHaveAttribute('aria-checked', 'false');

    // 1) 标签页 1 点击开启 → 校验 PUT 200 与标签页 2 实时同步
    const putOnP = page.waitForResponse((r) => r.url().includes('/api/prefs/subagent-spawn-approval') && r.request().method() === 'PUT');
    await toggle1.click();
    const putOn = await putOnP;
    expect(putOn.status()).toBe(200);
    expect(await putOn.json()).toEqual({ ok: true, enabled: true });

    await expect(toggle1).toHaveAttribute('aria-checked', 'true', { timeout: 8_000 });
    await expect(toggle2, '另一标签页须通过 WS 实时同步为 true').toHaveAttribute('aria-checked', 'true', { timeout: 10_000 });

    // 刷新验证
    await page.reload({ waitUntil: 'domcontentloaded' });
    const { section: sec1Reload } = await openSettingsSubagentSection(page);
    await expect(sec1Reload.getByTestId('subagent-spawn-approval-toggle')).toHaveAttribute('aria-checked', 'true');

    // 2) 重启后端服务（复用同一隔离目录），验证仍为开启且主会话派子代理弹卡
    await page2.close();
    page2 = null;
    await inst.stop({ cleanupDir: false });
    inst = await createIsolatedServer('ui-t16r', { existingRunDir: runDir });

    inst.writeScript('t16-after-restart-on', [
      { toolCall: { id: `toolu_t16_on_${uniq()}`, name: 'Agent', input: { subagent_type: 'Explore', description: '重启后仍拦截', prompt: '验证持久化拦截' } } },
      { say: 'T16_ON_DONE' },
    ]);
    await bootApp(page, inst.baseURL, { cleanStorage: false });
    const { section: secAfterRestart } = await openSettingsSubagentSection(page);
    await expect(secAfterRestart.getByTestId('subagent-spawn-approval-toggle')).toHaveAttribute('aria-checked', 'true');
    await closeSettingsModal(page);

    await openSeededSession(page, title);
    await sendChatMessage(page, '重启后派子代理 R358_SCRIPT:t16-after-restart-on');
    const card = page.getByTestId('subagent-spawn-card');
    await expect(card, '重启后开启状态仍须拦截并弹出子代理审批卡').toBeVisible({ timeout: 15_000 });
    await card.getByTestId('subagent-reject').click();
    await expect(card).toBeHidden({ timeout: 10_000 });

    // 3) 再次点击关闭：双标签页同步 false，派子代理恢复直派
    page2 = await context.newPage();
    await bootApp(page2, inst.baseURL);
    const { section: sec2Off } = await openSettingsSubagentSection(page2);
    const { section: sec1Off } = await openSettingsSubagentSection(page);
    await sec1Off.getByTestId('subagent-spawn-approval-toggle').click();
    await expect(sec1Off.getByTestId('subagent-spawn-approval-toggle')).toHaveAttribute('aria-checked', 'false', { timeout: 8_000 });
    await expect(sec2Off.getByTestId('subagent-spawn-approval-toggle')).toHaveAttribute('aria-checked', 'false', { timeout: 10_000 });
    await closeSettingsModal(page);

    const tidOff = `toolu_t16_off_${uniq()}`;
    inst.writeScript('t16-after-off', [
      { toolCall: { id: tidOff, name: 'Agent', input: { subagent_type: 'Explore', description: '关闭后恢复直派', prompt: '直派检查' } }, echoOutcome: true },
      { say: 'T16_OFF_DIRECT_OK' },
    ]);
    await sendChatMessage(page, '关闭后直派 R358_SCRIPT:t16-after-off');
    await expect(page.getByText('T16_OFF_DIRECT_OK').first(), '关闭后应不弹卡直接完成回合').toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('subagent-spawn-card')).toHaveCount(0);
    expect(inst.readCliLogs().some((r) => r.kind === 'subagent_started' && r.toolUseId === tidOff)).toBe(true);
  } finally {
    if (page2) await page2.close().catch(() => {});
    await inst.stop({ cleanupDir: true });
  }
});

test('T17 [B07 UI·公网托管受限态下设置页开关禁用且不可修改] standard 与 readonly-approve 下开关禁用且保持 false', async ({ page }) => {
  const inst = await createIsolatedServer('ui-t17', { omitPrefsFile: true });
  let edgeProxy = null;
  try {
    const pwd = await setStrongTunnelPassword(inst, 'R358!TunnelUi#2026');
    await inst.api('POST', '/api/onboarding/dismiss', { mode: 'dismiss' }).catch(() => {});

    let proxyMeta = { hostname: 'placeholder.trycloudflare.com', cfIp: '203.0.113.171', scheme: 'https' };
    edgeProxy = await startTunnelEdgeProxy(inst.port, () => proxyMeta);

    for (const profile of ['standard', 'readonly-approve']) {
      inst.setFakeCfState({ slug: `r358-t17-${profile.replace(/[^a-z]/g, '')}` });
      const st = await inst.api('POST', '/api/tunnel/start', { mode: 'quick', accessProfile: profile });
      expect(st.status).toBe(200);
      proxyMeta = { hostname: st.body.status.hostname, cfIp: '203.0.113.172', scheme: 'https' };

      await page.addInitScript(() => {
        try {
          localStorage.setItem('cgui-tour-seen', '1');
          localStorage.setItem('cgui-guide-done', '1');
          localStorage.setItem('cgui-onboarding-dismissed', '1');
          localStorage.setItem('cgui-env-dismissed', '1');
        } catch {}
      });
      for (const api of ['**/api/version-check', '**/api/claude-version-check', '**/api/claude-update/status']) {
        await page.route(api, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{"hasUpdate":false}' }));
      }
      await page.goto(edgeProxy.baseURL, { waitUntil: 'domcontentloaded' });
      const passIn = page.locator('input[type="password"]').first();
      if (await passIn.waitFor({ state: 'visible', timeout: 10_000 }).then(() => true).catch(() => false)) {
        await passIn.fill(pwd);
        await page.getByRole('button', { name: /登录|解锁|进入/ }).first().click();
        await expect(passIn).toBeHidden({ timeout: 15_000 });
      }

      const { section } = await openSettingsSubagentSection(page);
      const toggle = section.getByTestId('subagent-spawn-approval-toggle');
      await expect(toggle).toBeVisible();
      await expect(toggle).toHaveAttribute('aria-checked', 'false');
      const isDisabled = await toggle.evaluate((el) => Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'));
      expect(isDisabled, `${profile} 公网受限态下开关必须处于禁用态`).toBe(true);
      expect((await inst.api('GET', '/api/prefs/subagent-spawn-approval')).body).toEqual({ enabled: false });

      await inst.api('POST', '/api/tunnel/stop');
    }
  } finally {
    if (edgeProxy) await edgeProxy.close();
    await inst.api('POST', '/api/tunnel/stop').catch(() => {});
    await inst.stop();
  }
});

test('T18 [B15·设置中心全页签无授权超时控件 + 四类卡片桌面与移动端均无过时超时文案] 覆盖 Bash / subagent_spawn / auto_denial / cu-access-card', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));
  const inst = await createIsolatedServer('ui-t18', {
    initialPrefsRaw: `${JSON.stringify({ subagentSpawnApproval: true }, null, 2)}\n`,
  });
  let cuHang = null;
  try {
    await inst.enableComputerUse();
    const sidMain = crypto.randomUUID();
    const sidAuto = crypto.randomUUID();
    const titleMain = `R358_T18_MAIN_${uniq()}`;
    const titleAuto = `R358_T18_AUTO_${uniq()}`;
    inst.seedSession(sidMain, titleMain);
    inst.seedSession(sidAuto, titleAuto);

    await bootApp(page, inst.baseURL);

    // 1) 遍历设置中心全部页签：绝不存在任何授权卡超时配置控件
    const panel = await openSettingsModal(page);
    const navTabs = panel.locator('[data-testid^="settings-tab-"]');
    const tabCount = await navTabs.count();
    expect(tabCount, '设置中心应至少包含 15 个分类页签').toBeGreaterThanOrEqual(15);

    const FORBIDDEN_SETTINGS_TIMEOUT_RE = /权限卡?超时|授权卡?超时|审批超时|超时自动拒绝|授权超时开关|超时时长.*授权|授权.*超时时长/i;
    for (let i = 0; i < tabCount; i += 1) {
      const tab = navTabs.nth(i);
      const tabLabel = (await tab.innerText()).trim();
      await tab.click();
      await page.waitForTimeout(80);
      const contentText = await panel.evaluate((root) => {
        const clone = root.cloneNode(true);
        clone.querySelectorAll('[data-testid^="settings-tab-"]').forEach((n) => n.remove());
        return clone.innerText || '';
      });
      expect(contentText, `设置页签「${tabLabel}」不得出现授权卡超时配置控件`).not.toMatch(FORBIDDEN_SETTINGS_TIMEOUT_RE);
    }
    await closeSettingsModal(page);

    // 2) 分别触发 4 类授权卡片并在桌面（1360×900）与移动端（375×812）检查可见文案
    const FORBIDDEN_CARD_WORDING_RE = /15\s*分钟|10\s*分钟|30\s*分钟|自动拒绝|超时过期|超时自动/;

    const assertCardCleanOnBothViewports = async (label, locator) => {
      await page.setViewportSize({ width: 1360, height: 900 });
      await expect(locator, `桌面视口应展示 ${label}`).toBeVisible({ timeout: 15_000 });
      const desktopText = await locator.innerText();
      expect(desktopText, `桌面视口 ${label} 不得含过时超时文案`).not.toMatch(FORBIDDEN_CARD_WORDING_RE);

      await page.setViewportSize({ width: 375, height: 812 });
      await expect(locator, `移动端视口应展示 ${label}`).toBeVisible({ timeout: 10_000 });
      const mobileText = await locator.innerText();
      expect(mobileText, `移动端视口 ${label} 不得含过时超时文案`).not.toMatch(FORBIDDEN_CARD_WORDING_RE);

      await page.setViewportSize({ width: 1360, height: 900 });
    };

    // 2a. 普通工具权限卡（Bash）与子代理审批卡（subagent_spawn）
    inst.writeScript('t18-cards-1', [
      { toolCall: { id: `toolu_t18_bash_${uniq()}`, name: 'Bash', input: { command: 'echo r358-t18-bash-check' } } },
      { toolCall: { id: `toolu_t18_sub_${uniq()}`, name: 'Agent', input: { subagent_type: 'Explore', description: 'T18 子代理文案校验', prompt: '检查卡片文案' } } },
      { say: 'T18_MAIN_CARDS_DONE' },
    ]);

    await openSeededSession(page, titleMain);
    await sendChatMessage(page, '触发普通工具与子代理卡 R358_SCRIPT:t18-cards-1');

    const bashCard = page.locator('main aside, [data-cgui="permission-card"]').filter({ hasText: /echo r358-t18-bash-check/ }).first();
    await assertCardCleanOnBothViewports('普通工具权限卡(Bash)', bashCard);
    const pendBash = await waitFor(async () => (await inst.getPendingPermissions()).find((p) => p.sessionId === sidMain && p.toolName === 'Bash') || null, 8_000, 60);
    expect(pendBash).toBeTruthy();
    await inst.respondPermission(pendBash.id, { decision: 'allow' }, { nonce: pendBash.nonce });

    const subCard = page.getByTestId('subagent-spawn-card').first();
    await assertCardCleanOnBothViewports('子代理审批卡(subagent-spawn-card)', subCard);
    await subCard.getByTestId('subagent-reject').click();
    await expect(subCard).toBeHidden({ timeout: 10_000 });

    // 2b. 自动模式事后拦截卡（auto_denial）
    inst.writeScript('t18-auto-denial', [
      { autoDeny: { id: `toolu_t18_ad_${uniq()}`, name: 'Bash', input: { command: 'echo r358-t18-ad' }, decisionReason: 'T18 事后拦截文案校验' } },
      { say: 'T18_AD_BLOCKED' },
    ]);
    const cAuto = await inst.api('POST', '/api/chat', {
      sessionId: sidAuto,
      cwd: inst.ws,
      prompt: 'T18AD R358_SCRIPT:t18-auto-denial',
      permissionMode: 'auto',
    });
    expect(cAuto.status).toBe(200);
    const sseAuto = inst.openSse(cAuto.body.pid);
    await sseAuto.waitEvent((e) => e?.type === 'done', 12_000);
    sseAuto.close();

    const pendAd = await waitFor(async () => (await inst.getPendingPermissions()).find((p) => p.sessionId === sidAuto && p.kind === 'auto_denial') || null, 10_000, 60);
    expect(pendAd).toBeTruthy();
    await openSeededSession(page, titleAuto);
    const adCard = page.locator('main aside, [data-cgui="permission-card"]').filter({ hasText: /echo r358-t18-ad|T18 事后拦截文案校验/ }).first();
    await assertCardCleanOnBothViewports('事后拦截卡(auto_denial)', adCard);
    await inst.respondPermission(pendAd.id, { decision: 'deny', userConfirmed: true }, { nonce: pendAd.nonce });

    // 2c. 电脑操控授权卡（cu-access-card）
    const cuSess = await inst.startCuSession(sidMain, { prompt: 'T18 CU card' });
    cuHang = openHangingRequest(inst.port, {
      method: 'POST',
      path: '/api/computer-use/access/request',
      body: { clipboard: true, reason: 'T18 电脑操控文案校验' },
      headers: { 'X-CGUI-CU-Access': cuSess.accessToken },
    });
    const cuPend = await waitFor(async () => {
      const r = await inst.api('GET', '/api/computer-use/access/pending');
      return (r.body?.requests || []).find((x) => x.sessionId === sidMain) || null;
    }, 10_000, 60);
    expect(cuPend).toBeTruthy();
    await openSeededSession(page, titleMain);
    const cuCard = page.getByTestId('cu-access-card').first();
    await assertCardCleanOnBothViewports('电脑操控授权卡(cu-access-card)', cuCard);

    await inst.api('POST', `/api/computer-use/access/respond/${encodeURIComponent(cuPend.id)}`, { decision: 'deny' });
    await cuHang.promise;
  } finally {
    cuHang?.abort();
    await inst.stop();
  }
});
