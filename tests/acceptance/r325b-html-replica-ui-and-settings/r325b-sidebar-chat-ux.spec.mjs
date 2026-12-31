// r325b-html-replica-ui-and-settings 纯黑盒验收测试（三）：T11–T14
// 覆盖模块 C 后半（B13, B14, B16）：会话行 hover 快捷归档/删除与撤销及移动端、
// 子代理面包屑双路径（独立会话 + SubagentView 覆层 + 重命名同步 + XSS/原型键安全）、
// 单窗格列宽与拖柄自适应左右面板（零 container-type 劫持、存储不被篡改、TurnScrubber 避让、窄屏隐藏拖柄）。
import {
  test, expect,
  apiJson, getManifest,
  openMainSession, openSessionByPattern, ensureProjectExpanded, assertNoHorizontalOverflow,
} from './helpers/ui.mjs';

test('T11 [B13] 会话行 hover 快捷归档/删除（未悬停 pointerEvents:none、不冒泡、确认删除+5s 撤销、多选隐藏、移动端 ⋮ 常显零重叠）', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openMainSession(page, { cleanStorage: true });

  const targetRow = page.locator('[data-cgui="session-row"]').filter({ hasText: 'R325B_ARCHIVE_TARGET' }).first();
  await expect(targetRow, '侧栏应可见目标测试会话 R325B_ARCHIVE_TARGET').toBeVisible({ timeout: 10_000 });

  // 1) 桌面未悬停态：时间可见，session-actions 不可见且 pointerEvents === 'none'
  await page.mouse.move(760, 20);
  await page.waitForTimeout(220);
  const idleState = await targetRow.evaluate((row) => {
    const timeEl = row.querySelector('[data-testid="session-row-time"]');
    const actions = row.querySelector('[data-cgui="session-actions"]');
    return {
      timeOpacity: timeEl ? parseFloat(getComputedStyle(timeEl).opacity) : -1,
      actionsPtr: actions ? getComputedStyle(actions).pointerEvents : null,
      actionsOpacity: actions ? parseFloat(getComputedStyle(actions).opacity) : -1,
    };
  });
  expect(idleState.timeOpacity, '未悬停态相对时间应清晰可见').toBeGreaterThan(0.5);
  expect(idleState.actionsPtr, '未悬停态 [data-cgui="session-actions"] 必须为 pointer-events: none 防误点').toBe('none');
  expect(idleState.actionsOpacity, '未悬停态快捷操作区应不可见').toBeLessThanOrEqual(0.05);

  // 2) 悬停会话行：时间淡出，三钮（归档/删除/⋮）显现可点
  await targetRow.hover();
  await page.waitForTimeout(220);
  const hoverState = await targetRow.evaluate((row) => {
    const timeEl = row.querySelector('[data-testid="session-row-time"]');
    const actions = row.querySelector('[data-cgui="session-actions"]');
    return {
      timeOpacity: timeEl ? parseFloat(getComputedStyle(timeEl).opacity) : -1,
      actionsPtr: actions ? getComputedStyle(actions).pointerEvents : null,
    };
  });
  expect(hoverState.timeOpacity, '悬停态相对时间应淡出为 0').toBe(0);
  expect(hoverState.actionsPtr, '悬停态操作区应恢复可点击').not.toBe('none');

  const quickArchiveBtn = targetRow.locator('[data-testid="session-quick-archive-btn"]');
  const quickDeleteBtn = targetRow.locator('[data-testid="session-quick-delete-btn"]');
  const moreBtn = targetRow.locator('[data-testid="session-actions-btn"]');
  await expect(quickArchiveBtn, '悬停应显示快捷归档按钮').toBeVisible();
  await expect(quickDeleteBtn, '悬停应显示快捷删除按钮').toBeVisible();
  await expect(moreBtn, '悬停应显示 ⋮ 更多操作按钮').toBeVisible();

  // 3) 点击 ⋮ 展开低频菜单（置顶/重命名等）后关闭
  await moreBtn.click();
  await expect(page.getByRole('menuitem', { name: /重命名/ }).or(page.getByRole('button', { name: /重命名/ })).first(), '⋮ 菜单应包含重命名等低频操作').toBeVisible({ timeout: 5_000 });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(120);

  // 4) 点击快捷归档：不冒泡（主会话仍处于选中打开态），立即归档，随后取消归档恢复
  await targetRow.hover();
  await quickArchiveBtn.click();
  await expect(targetRow, '点击快捷归档后会话应从活跃列表移入归档').toBeHidden({ timeout: 8_000 });
  await expect(page.locator('[data-testid="session-breadcrumb"]').first(), '点击快捷归档不得冒泡切换当前主会话').toContainText('R325B_MAIN_SESSION');

  // 展开已归档视图并取消归档恢复（r384：项目分组下的「已归档 (N)」按钮已移除，改走侧栏顶栏视图菜单「仅看已归档」）
  const viewMenuBtn = page.locator('[data-testid="sidebar-view-menu-btn"]').first();
  const viewMenu = page.locator('[data-testid="sidebar-view-menu-popover"]');
  const onlyArchivedBtn = viewMenu.getByRole('button', { name: '仅看已归档', exact: true });
  await expect(viewMenuBtn, '侧栏顶栏应有视图菜单入口').toBeVisible({ timeout: 8_000 });
  await viewMenuBtn.click();
  await expect(onlyArchivedBtn, '视图菜单应有「仅看已归档」').toBeVisible({ timeout: 8_000 });
  await onlyArchivedBtn.click();
  await page.keyboard.press('Escape');
  const archivedRow = page.locator('[data-cgui="session-row"]').filter({ hasText: 'R325B_ARCHIVE_TARGET' }).first();
  await expect(archivedRow, '已归档视图应出现目标会话').toBeVisible({ timeout: 8_000 });
  await archivedRow.hover();
  await archivedRow.locator('[data-testid="session-quick-archive-btn"]').click();
  await viewMenuBtn.click();
  await expect(onlyArchivedBtn, '再次打开视图菜单应能切换「仅看已归档」').toBeVisible({ timeout: 8_000 });
  await onlyArchivedBtn.click();
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-cgui="session-row"]').filter({ hasText: 'R325B_ARCHIVE_TARGET' }).first(), '取消归档后目标会话应恢复到常规列表').toBeVisible({ timeout: 8_000 });

  // 5) 点击快捷删除：不冒泡、弹应用内确认框、确认后进入 5s 撤销倒计时，点击「撤销」无损恢复
  const restoredRow = page.locator('[data-cgui="session-row"]').filter({ hasText: 'R325B_ARCHIVE_TARGET' }).first();
  await restoredRow.hover();
  await restoredRow.locator('[data-testid="session-quick-delete-btn"]').click();
  const confirmDlg = page.locator('[data-cgui-confirm]');
  await expect(confirmDlg, '点击快捷删除应弹出非原生确认对话框 [data-cgui-confirm]').toBeVisible({ timeout: 5_000 });
  await expect(page.locator('[data-testid="session-breadcrumb"]').first(), '点击快捷删除不得冒泡切换主会话').toContainText('R325B_MAIN_SESSION');
  await confirmDlg.getByRole('button', { name: /删除|确定|确认/ }).first().click();

  // 5 秒撤销条出现并点击撤销
  const undoBtn = page.getByRole('button', { name: /撤销/ }).first();
  await expect(undoBtn, '确认删除后应进入 5 秒可撤销倒计时并显示「撤销」按钮').toBeVisible({ timeout: 6_000 });
  await undoBtn.click();
  await expect(page.locator('[data-cgui="session-row"]').filter({ hasText: 'R325B_ARCHIVE_TARGET' }).first(), '点击撤销后会话应无损恢复').toBeVisible({ timeout: 8_000 });

  // 6) 开启批量多选模式：隐藏单行快捷归档与快捷删除按钮防误删
  const batchToggle = page.locator('[data-testid="sidebar-batch-delete-toggle"]').first();
  await expect(batchToggle, '侧栏应存在批量多选开关').toBeVisible({ timeout: 5_000 });
  await batchToggle.click();
  await page.waitForTimeout(150);
  await page.locator('[data-cgui="session-row"]').filter({ hasText: 'R325B_ARCHIVE_TARGET' }).first().hover();
  expect(await page.locator('[data-testid="session-quick-archive-btn"]:visible').count(), '批量多选模式下单行快捷归档钮必须隐藏').toBe(0);
  expect(await page.locator('[data-testid="session-quick-delete-btn"]:visible').count(), '批量多选模式下单行快捷删除钮必须隐藏').toBe(0);
  await batchToggle.click();

  // 7) 移动端（390×844）：常显 ⋮ 按钮，与相对时间水平并排零重叠，快捷归档/删除钮隐藏
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(200);
  const mobileMenu = page.getByRole('button', { name: '打开会话列表菜单' }).first();
  await expect(mobileMenu).toBeVisible({ timeout: 8_000 });
  await mobileMenu.click();
  await page.waitForTimeout(220);
  const wsEntry = page.getByRole('button', { name: '会话与工作区' }).first();
  if (await wsEntry.isVisible().catch(() => false)) {
    await wsEntry.click();
    await page.waitForTimeout(180);
  }
  await ensureProjectExpanded(page, 'r325b-ws-alpha');
  const mobRow = page.locator('[data-cgui="session-row"]').filter({ hasText: 'R325B_ARCHIVE_TARGET' }).first();
  await expect(mobRow).toBeVisible({ timeout: 8_000 });

  const mobAudit = await mobRow.evaluate((row) => {
    const timeEl = row.querySelector('[data-testid="session-row-time"]');
    const more = row.querySelector('[data-testid="session-actions-btn"]');
    const arc = row.querySelector('[data-testid="session-quick-archive-btn"]');
    const del = row.querySelector('[data-testid="session-quick-delete-btn"]');
    const isVis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) > 0.1;
    };
    const tr = timeEl?.getBoundingClientRect();
    const mr = more?.getBoundingClientRect();
    const overlap = Boolean(tr && mr && !(tr.right <= mr.left + 1 || mr.right <= tr.left + 1 || tr.bottom <= mr.top + 1 || mr.bottom <= tr.top + 1));
    return {
      timeVis: isVis(timeEl),
      moreVis: isVis(more),
      arcVis: isVis(arc),
      delVis: isVis(del),
      overlap,
    };
  });
  expect(mobAudit.moreVis, '移动端会话行应常显 ⋮ 操作钮').toBe(true);
  expect(mobAudit.timeVis, '移动端会话行相对时间应可见').toBe(true);
  expect(mobAudit.overlap, '移动端 ⋮ 按钮与相对时间必须水平并排零重叠').toBe(false);
  expect(mobAudit.arcVis, '移动端应隐藏快捷归档钮').toBe(false);
  expect(mobAudit.delVis, '移动端应隐藏快捷删除钮').toBe(false);
});

test('T12 [B14] 子代理面包屑双路径显示主会话标题（独立会话 + SubagentView 覆层）、点返母会话、重命名同步与 XSS/原型键安全', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openMainSession(page, { cleanStorage: true });

  // 0) 普通主会话面包屑展示「工作区文件夹名 / 主会话标题」
  await expect(page.locator('[data-testid="breadcrumb-parent"]').first()).toContainText('r325b-ws-alpha');
  await expect(page.locator('[data-testid="session-breadcrumb"]').first()).toContainText('R325B_MAIN_SESSION');

  // 1) 路径 1（独立会话打开）：从侧栏展开主会话子代理并点击打开
  const mainRow = page.locator('[data-cgui="session-row"]').filter({ hasText: 'R325B_MAIN_SESSION' }).first();
  const subExpander = mainRow.locator('button[aria-expanded], button[title*="子代理"], button[title*="子任务"], button[aria-label*="子代理"]').first();
  if (await subExpander.isVisible().catch(() => false)) {
    if ((await subExpander.getAttribute('aria-expanded')) !== 'true') {
      await subExpander.click();
      await page.waitForTimeout(180);
    }
  }
  const sidebarSubItem = page.locator('[data-cgui="sidebar"]').getByText('R325B 主会话子代理任务').first();
  const hasSidebarSub = await sidebarSubItem.isVisible({ timeout: 4_000 }).catch(() => false);
  if (hasSidebarSub) {
    await sidebarSubItem.click();
    await page.waitForTimeout(250);
    const parentBtn = page.locator('[data-testid="breadcrumb-parent"]').first();
    await expect(parentBtn, '独立会话路径打开子代理应呈现 [data-testid="breadcrumb-parent"]').toBeVisible({ timeout: 8_000 });
    const meta1 = await parentBtn.evaluate((el) => ({
      tag: el.tagName,
      type: el.getAttribute('type'),
      text: (el.innerText || '').trim(),
    }));
    expect(meta1.tag, '独立子代理父级面包屑必须为原生 <button>').toBe('BUTTON');
    expect(meta1.type, '独立子代理父级面包屑必须为 type="button"').toBe('button');
    expect(meta1.text, `子代理父级应显示主会话标题而非项目文件夹名，实测：「${meta1.text}」`).toContain('R325B_MAIN_SESSION');
    expect(meta1.text, '子代理父级绝不得显示项目文件夹名 r325b-ws-alpha').not.toContain('r325b-ws-alpha');

    // 点击父级立即切回主会话
    await parentBtn.click();
    await expect(page.locator('[data-testid="breadcrumb-parent"]').first(), '点击父级面包屑应立刻切回主会话').toContainText('r325b-ws-alpha', { timeout: 8_000 });
  }

  // 2) 路径 2（SubagentView 覆层打开）：从对话任务卡进入 SubagentView
  const openOverlaySub = async () => {
    const heads = page.locator('[data-work-group-head]');
    for (let i = 0; i < (await heads.count()); i += 1) {
      const h = heads.nth(i);
      if ((await h.getAttribute('aria-expanded')) !== 'true') await h.click().catch(() => {});
    }
    const btn = page.getByRole('button', { name: '在子代理会话窗口打开' }).first();
    await expect(btn).toBeVisible({ timeout: 8_000 });
    await btn.click();
    await expect(page.locator('[data-cgui="subagent-view"]').first()).toBeVisible({ timeout: 8_000 });
  };

  await openOverlaySub();
  const overlayParent = page.locator('[data-testid="subagent-breadcrumb-parent"]').first();
  await expect(overlayParent).toBeVisible();
  const meta2 = await overlayParent.evaluate((el) => ({
    tag: el.tagName,
    type: el.getAttribute('type'),
    text: (el.innerText || '').trim(),
  }));
  expect(meta2.tag).toBe('BUTTON');
  expect(meta2.type).toBe('button');
  expect(meta2.text, '覆层路径父级面包屑应显示实时主会话标题').toContain('R325B_MAIN_SESSION');
  expect(meta2.text).not.toContain('r325b-ws-alpha');

  // 点击返回主会话
  await overlayParent.click();
  await expect(page.locator('[data-cgui="subagent-view"]')).toHaveCount(0, { timeout: 8_000 });

  // 3) 修改主会话自定义标题后，子代理面包屑同步更新（try/finally 还原自定义标题，防止污染后续串行用例）
  const mainSid = getManifest().ids.MAIN_SID;
  let renameBlockErr = null;
  try {
    const rowToRename = page.locator('[data-cgui="session-row"]').filter({ hasText: 'R325B_MAIN_SESSION' }).first();
    await rowToRename.hover();
    await rowToRename.locator('[data-testid="session-actions-btn"]').click();
    await page.getByRole('menuitem', { name: /重命名/ }).or(page.getByRole('button', { name: /重命名/ })).first().click();
    const renameInput = page.locator('[data-cgui="sidebar"] input[type="text"], [data-cgui="sidebar"] input:not([type])').first();
    await expect(renameInput, '应出现重命名输入框').toBeVisible({ timeout: 5_000 });
    await renameInput.fill('R325B_RENAMED_PARENT_TITLE');
    const renameDone = page.waitForResponse(
      (res) => res.url().includes('/api/prefs/custom-titles') && res.request().method() === 'PUT',
      { timeout: 8_000 },
    );
    await renameInput.press('Enter');
    const renameRes = await renameDone;
    expect(renameRes.status(), '重命名主会话接口应返回 200').toBe(200);
    await expect(page.locator('[data-testid="session-breadcrumb"]').first(), '主会话标题应更新为新标题').toContainText('R325B_RENAMED_PARENT_TITLE', { timeout: 8_000 });

    // 覆层路径复核同步标题
    await openOverlaySub();
    await expect(page.locator('[data-testid="subagent-breadcrumb-parent"]').first(), '重命名后覆层父级面包屑应实时同步新标题').toContainText('R325B_RENAMED_PARENT_TITLE');
    await page.locator('[data-testid="subagent-breadcrumb-parent"]').first().click();
    await expect(page.locator('[data-cgui="subagent-view"]')).toHaveCount(0, { timeout: 8_000 });

    // 若侧栏子代理入口存在，一并复核独立会话路径同步标题
    const subItemAgain = page.locator('[data-cgui="sidebar"]').getByText('R325B 主会话子代理任务').first();
    if (await subItemAgain.isVisible().catch(() => false)) {
      await subItemAgain.click();
      await expect(page.locator('[data-testid="breadcrumb-parent"]').first(), '重命名后独立会话路径父级面包屑应实时同步新标题').toContainText('R325B_RENAMED_PARENT_TITLE', { timeout: 8_000 });
      await page.locator('[data-testid="breadcrumb-parent"]').first().click();
    }

    // 4) 特殊字符（含 <img onerror>/<script> 与原型键 constructor）安全纯文本渲染防 XSS
    await openSessionByPattern(page, /constructor/, { workspaceName: 'r325b-ws-alpha' });
    const xssHeads = page.locator('[data-work-group-head]');
    for (let i = 0; i < (await xssHeads.count()); i += 1) {
      const h = xssHeads.nth(i);
      if ((await h.getAttribute('aria-expanded')) !== 'true') await h.click().catch(() => {});
    }
    await page.getByRole('button', { name: '在子代理会话窗口打开' }).first().click();
    await expect(page.locator('[data-cgui="subagent-view"]').first()).toBeVisible({ timeout: 8_000 });

    const xssCheck = await page.evaluate(() => {
      const p = document.querySelector('[data-testid="subagent-breadcrumb-parent"]');
      return {
        text: p ? (p.textContent || '') : '',
        injectedImgCount: document.querySelectorAll('img[src="x"]').length,
        xssHit: window.__r325bXssHit ?? null,
      };
    });
    expect(xssCheck.text, '原型键名 constructor 与尖括号标签应原样纯文本显示').toContain('constructor');
    expect(xssCheck.text, 'HTML 标签文本应作为纯文本展示而非被解析').toContain('<img');
    expect(xssCheck.injectedImgCount, '严禁将标题中 HTML 解析为 DOM 节点').toBe(0);
    expect(xssCheck.xssHit, '严禁执行标题中的任何脚本').toBeNull();
  } catch (err) {
    renameBlockErr = err;
    throw err;
  } finally {
    const resetRes = await apiJson('PUT', '/api/prefs/custom-titles', { sessionId: mainSid, title: '' });
    if (resetRes.status !== 200 || !resetRes.json?.ok) {
      const msg = `T12 清理主会话自定义标题失败: HTTP ${resetRes.status} ${resetRes.text}`;
      if (!renameBlockErr) throw new Error(msg);
      console.error(msg);
    }
  }
});

test('T13 [B16a] 单窗格列宽自适应左右面板：containerType===normal、无偏好自动收敛、大屏 1080px 展开右面板收敛且不篡改存储与收起恢复、非法值回退', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openMainSession(page, { cleanStorage: true });

  // 1) [data-cgui-single-chat="1"] 计算 containerType === 'normal'（绝不劫持 fixed 包含块）
  const singleChatEl = page.locator('[data-cgui-single-chat="1"]').first();
  await expect(singleChatEl, '单窗格会话应挂载 [data-cgui-single-chat="1"]').toBeVisible({ timeout: 8_000 });
  const containerType = await singleChatEl.evaluate((el) => getComputedStyle(el).containerType || 'normal');
  expect(containerType, '[data-cgui-single-chat="1"] 计算 containerType 必须为 normal，严禁 inline-size').toBe('normal');

  const measureCol = () => page.evaluate(() => {
    const host = document.querySelector('[data-cgui-single-chat="1"]');
    const col = document.querySelector('[data-cgui="composer"]') || document.querySelector('[data-cgui="message-assistant"]')?.parentElement;
    const hr = host?.getBoundingClientRect();
    const cr = col?.getBoundingClientRect();
    return {
      hostW: hr ? hr.width : 0,
      colW: cr ? cr.width : 0,
      leftGap: hr && cr ? cr.left - hr.left : 0,
      rightGap: hr && cr ? hr.right - cr.right : 0,
      stored: localStorage.getItem('cgui-chat-content-width'),
    };
  });

  // 2) 无自定义偏好：1440×900 仅展左栏内容列 <= 820px；展开 ~400px 右面板使容器 ~780px 后自动收敛且两侧留白各 >= 60px
  const defaultM = await measureCol();
  expect(defaultM.colW, `无偏好 1440×900 仅展左栏内容列宽应 <=820px，实测 ${defaultM.colW}`).toBeLessThanOrEqual(822);

  await page.locator('[data-testid="quick-panel-files"]').first().click();
  await expect(page.locator('[data-testid="right-panel-shell"]').first()).toBeVisible({ timeout: 8_000 });
  // 拖动右面板分隔条使右面板接近 400px（中间容器缩至约 760..800px）
  const rightResizer = page.locator('[data-testid="right-panel-resizer"]').first();
  const rpBox = await page.locator('[data-testid="right-panel-shell"]').first().boundingBox();
  const rrBox = await rightResizer.boundingBox();
  if (rpBox && rrBox && rpBox.width < 390) {
    const delta = -(400 - rpBox.width);
    await page.mouse.move(rrBox.x + rrBox.width / 2, rrBox.y + 180);
    await page.mouse.down();
    await page.mouse.move(rrBox.x + rrBox.width / 2 + delta, rrBox.y + 180, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(150);
  }
  const narrowDefault = await measureCol();
  expect(narrowDefault.colW, `展开右面板后无偏好内容列应自动收敛至 <=660px，实测 ${narrowDefault.colW}（容器 ${narrowDefault.hostW}）`).toBeLessThanOrEqual(660);
  expect(narrowDefault.leftGap, `展开右面板后左侧呼吸留白应 >=60px，实测 ${narrowDefault.leftGap}`).toBeGreaterThanOrEqual(58);
  expect(narrowDefault.rightGap, `展开右面板后右侧呼吸留白应 >=60px，实测 ${narrowDefault.rightGap}`).toBeGreaterThanOrEqual(58);

  // 3) 大屏偏好 1080px 落盘：展开右面板（容器 ~800px）时自动收敛 <=712px（两侧留白 >=44px）且严禁改写 localStorage；收起右面板后自动恢复 1080px
  await openMainSession(page, {
    cleanStorage: true,
    initStorage: {
      'cgui-chat-content-width': '1080',
      'cgui-restore-last-session': '1',
      'cgui-sidebar-width': '240',
    },
  });
  await page.setViewportSize({ width: 1520, height: 900 });
  await page.waitForTimeout(160);
  const wide1080 = await measureCol();
  expect(wide1080.stored, '持久化偏好应为 1080').toBe('1080');
  expect(wide1080.colW, `大屏仅展左栏时应按偏好渲染约 1080px，实测 ${wide1080.colW}`).toBeGreaterThanOrEqual(1040);

  // 调整视口与右面板使单窗格容器落在 ~800px
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator('[data-testid="quick-panel-files"]').first().click();
  await expect(page.locator('[data-testid="right-panel-shell"]').first()).toBeVisible({ timeout: 8_000 });
  const rp2 = await page.locator('[data-testid="right-panel-shell"]').first().boundingBox();
  const rr2 = await page.locator('[data-testid="right-panel-resizer"]').first().boundingBox();
  if (rp2 && rr2 && rp2.width < 395) {
    const delta = -(400 - rp2.width);
    await page.mouse.move(rr2.x + rr2.width / 2, rr2.y + 180);
    await page.mouse.down();
    await page.mouse.move(rr2.x + rr2.width / 2 + delta, rr2.y + 180, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(160);
  }
  const squeezed1080 = await measureCol();
  expect(squeezed1080.colW, `1080px 偏好在容器 ~800px 下应自动收敛 <=712px，实测 ${squeezed1080.colW}`).toBeLessThanOrEqual(714);
  expect(squeezed1080.leftGap, `收敛后左侧呼吸留白应 >=44px，实测 ${squeezed1080.leftGap}`).toBeGreaterThanOrEqual(42);
  expect(squeezed1080.rightGap, `收敛后右侧呼吸留白应 >=44px，实测 ${squeezed1080.rightGap}`).toBeGreaterThanOrEqual(42);
  expect(squeezed1080.stored, '容器变窄收敛时严禁改写 localStorage[cgui-chat-content-width]').toBe('1080');

  // 关闭右面板并恢复宽视口：列宽自动恢复 ~1080px
  await page.locator('[data-testid="quick-panel-files"]').first().click();
  await page.setViewportSize({ width: 1520, height: 900 });
  await page.waitForTimeout(180);
  const restored1080 = await measureCol();
  expect(restored1080.stored).toBe('1080');
  expect(restored1080.colW, `关闭右面板后应自动恢复 1080px 偏好宽度，实测 ${restored1080.colW}`).toBeGreaterThanOrEqual(1040);

  // 4) 非法 cgui-chat-content-width 值安全丢弃回退自适应
  for (const bad of ['NaN', 'Infinity', '-100', '0', 'abc']) {
    await openMainSession(page, { cleanStorage: true, initStorage: { 'cgui-chat-content-width': bad } });
    const m = await measureCol();
    expect(m.colW, `非法列宽 ${bad} 回退自适应后宽度应正常落在 [480, 840]，实测 ${m.colW}`).toBeGreaterThanOrEqual(480);
    expect(m.colW, `非法列宽 ${bad} 回退自适应后宽度应正常落在 [480, 840]，实测 ${m.colW}`).toBeLessThanOrEqual(840);
  }
});

test('T14 [B16b] 单窗格拖柄贴边对齐、拖至上限零回弹、TurnScrubber 避让零重叠与窄容器自动隐藏拖柄', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openMainSession(page, {
    cleanStorage: true,
    initStorage: { 'cgui-restore-last-session': '1' },
  });

  // 1) 拖柄左右边缘紧贴实际生效内容列外侧（误差 <= 2px）
  const leftHandle = page.locator('[data-testid="chat-width-handle-left"]').first();
  const rightHandle = page.locator('[data-testid="chat-width-handle-right"]').first();
  await expect(leftHandle, '宽屏应显示左侧列宽拖柄').toBeVisible({ timeout: 8_000 });
  await expect(rightHandle, '宽屏应显示右侧列宽拖柄').toBeVisible({ timeout: 8_000 });

  const alignCheck = await page.evaluate(() => {
    const col = document.querySelector('[data-cgui="composer"]');
    const lh = document.querySelector('[data-testid="chat-width-handle-left"]');
    const rh = document.querySelector('[data-testid="chat-width-handle-right"]');
    const cr = col.getBoundingClientRect();
    const lr = lh.getBoundingClientRect();
    const rr = rh.getBoundingClientRect();
    const lCenter = lr.left + lr.width / 2;
    const rCenter = rr.left + rr.width / 2;
    return {
      leftDelta: Math.min(Math.abs(lr.right - cr.left), Math.abs(lCenter - cr.left)),
      rightDelta: Math.min(Math.abs(rr.left - cr.right), Math.abs(rCenter - cr.right)),
    };
  });
  expect(alignCheck.leftDelta, `左拖柄应紧贴内容列左缘 (<=2px)，实测 ${alignCheck.leftDelta}`).toBeLessThanOrEqual(2.5);
  expect(alignCheck.rightDelta, `右拖柄应紧贴内容列右缘 (<=2px)，实测 ${alignCheck.rightDelta}`).toBeLessThanOrEqual(2.5);

  // 2) 向右拖至容器上限后松手零回弹
  const rBox = await rightHandle.boundingBox();
  await page.mouse.move(rBox.x + rBox.width / 2, rBox.y + rBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(rBox.x + 360, rBox.y + rBox.height / 2, { steps: 10 });
  const maxMidW = await page.locator('[data-cgui="composer"]').first().evaluate((e) => e.getBoundingClientRect().width);
  await page.mouse.up();
  await page.waitForTimeout(160);
  const maxAfterW = await page.locator('[data-cgui="composer"]').first().evaluate((e) => e.getBoundingClientRect().width);
  expect(Math.abs(maxAfterW - maxMidW), `拖至上限松手零回弹 (${maxMidW} vs ${maxAfterW})`).toBeLessThanOrEqual(3);

  // 3) 含 TurnScrubber（4 轮对话）且容器宽在 608..800px 区间时，内容列右缘与 TurnScrubber 及右拖柄均零重叠
  await page.evaluate(() => localStorage.removeItem('cgui-chat-content-width'));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="composer"]').first()).toBeVisible({ timeout: 15_000 });
  await page.setViewportSize({ width: 1320, height: 900 });
  await page.locator('[data-testid="quick-panel-files"]').first().click();
  await expect(page.locator('[data-testid="right-panel-shell"]').first()).toBeVisible({ timeout: 8_000 });
  await page.waitForTimeout(200);

  const scrubberAudit = await page.evaluate(() => {
    const host = document.querySelector('[data-cgui-single-chat="1"]');
    const col = document.querySelector('[data-cgui="composer"]');
    const scrub = document.querySelector('[data-cgui="turn-scrubber"]');
    const rh = document.querySelector('[data-testid="chat-width-handle-right"]');
    const hr = host?.getBoundingClientRect();
    const cr = col?.getBoundingClientRect();
    const sr = scrub?.getBoundingClientRect();
    const rhr = rh?.getBoundingClientRect();
    const vis = (el, r) => Boolean(el && r && r.width > 0 && r.height > 0 && getComputedStyle(el).display !== 'none' && getComputedStyle(el).visibility !== 'hidden');
    return {
      hostW: hr ? hr.width : 0,
      hasScrubber: vis(scrub, sr),
      colRight: cr ? cr.right : 0,
      scrubberLeft: sr ? sr.left : 9999,
      rhVis: vis(rh, rhr),
      rhRight: rhr ? rhr.right : 0,
    };
  });
  expect(scrubberAudit.hostW, `测试容器应落在 ~608..820px 窄中宽区间，实测 ${scrubberAudit.hostW}`).toBeGreaterThanOrEqual(580);
  expect(scrubberAudit.hostW).toBeLessThanOrEqual(840);
  if (scrubberAudit.hasScrubber) {
    expect(scrubberAudit.colRight, `内容列右缘 (${scrubberAudit.colRight}) 不得与 TurnScrubber 左缘 (${scrubberAudit.scrubberLeft}) 重叠`).toBeLessThanOrEqual(scrubberAudit.scrubberLeft + 1);
    if (scrubberAudit.rhVis) {
      expect(scrubberAudit.rhRight, `右拖柄右缘 (${scrubberAudit.rhRight}) 不得与 TurnScrubber 左缘 (${scrubberAudit.scrubberLeft}) 重叠`).toBeLessThanOrEqual(scrubberAudit.scrubberLeft + 2);
    }
  }

  // 4) 容器缩窄至可用上限 <= 480px：左右拖柄自动隐藏/禁用，无 min > max 异常
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.waitForTimeout(180);
  const rpResizer = page.locator('[data-testid="right-panel-resizer"]').first();
  if (await rpResizer.isVisible().catch(() => false)) {
    const box = await rpResizer.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + 160);
    await page.mouse.down();
    await page.mouse.move(box.x - 140, box.y + 160, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(180);
  }
  const tinyContainer = await page.evaluate(() => {
    const host = document.querySelector('[data-cgui-single-chat="1"]');
    const lh = document.querySelector('[data-testid="chat-width-handle-left"]');
    const rh = document.querySelector('[data-testid="chat-width-handle-right"]');
    const activeVis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden' && cs.pointerEvents !== 'none' && !el.hasAttribute('disabled');
    };
    return {
      hostW: host ? host.getBoundingClientRect().width : 9999,
      lhActive: activeVis(lh),
      rhActive: activeVis(rh),
    };
  });
  if (tinyContainer.hostW <= 568) {
    expect(tinyContainer.lhActive, `容器缩至 ${tinyContainer.hostW}px 时左拖柄应自动隐藏/禁用`).toBe(false);
    expect(tinyContainer.rhActive, `容器缩至 ${tinyContainer.hostW}px 时右拖柄应自动隐藏/禁用`).toBe(false);
  }
  await assertNoHorizontalOverflow(page, '极窄单窗格容器');
});
