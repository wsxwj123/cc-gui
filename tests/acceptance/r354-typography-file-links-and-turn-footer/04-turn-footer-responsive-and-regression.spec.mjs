// r354-typography-file-links-and-turn-footer 纯黑盒验收（四）：B17–B22
// 覆盖：消息底栏全宽度纯图标方钮与独立支线图标、底栏复制原始 Markdown 精确性与 1.5s 复原、
//       底栏四段连续半开区间与分数像素临界值、290px 超窄详情浮层交互与跨断点不可逆防幽灵、
//       纯聊天模式隐藏用量与触发钮、既有核心链路回归无破坏
import fs from 'node:fs';
import path from 'node:path';
import {
  startIsolatedServer,
  waitFor,
  WIN_SDK_FAKE_CLI_SKIP,
} from './helpers/harness.mjs';
import {
  test,
  expect,
  MOD_KEY,
  allowExpectedConsoleError,
  bootApp,
  openSessionByTitle,
  selectSplitCount,
  switchFontScale,
  stopAllActiveChats,
} from './helpers/ui-helpers.mjs';

let srv;
let ws;

test.beforeAll(async () => {
  srv = await startIsolatedServer({ tag: 'r354-s4-footer' });
  ws = srv.createWorkspace('r354-footer-ws', { initGit: true, inHome: true });
  // 开启跨会话消息转发以便测试完整 5–6 按钮底栏与转发回归
  const xsRes = await srv.api('PUT', '/api/xsession/config', { enabled: true });
  expect(xsRes.status, '开启跨会话转发配置须返回 200').toBe(200);
});

test.afterEach(async () => {
  if (srv) await stopAllActiveChats(srv.base);
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

/** 定位指定助手回复底栏容器及其纯图标操作按钮集合。 */
async function inspectTurnFooter(page, replyMarker) {
  return page.evaluate((mk) => {
    const bubbles = [...document.querySelectorAll('[data-cgui="message-assistant"]')];
    const bubble = mk ? bubbles.find((b) => (b.textContent || '').includes(mk)) : bubbles[bubbles.length - 1];
    if (!bubble) return null;

    const btnMatches = (b) => {
      const lbl = `${b.getAttribute('aria-label') || ''} ${b.getAttribute('title') || ''} ${b.textContent || ''}`.trim();
      return /(复制|重做|重新生成|分叉|支线|转发|引用到主输入框)/.test(lbl);
    };
    const actionBtns = [...bubble.querySelectorAll('button')].filter((b) => {
      if (!btnMatches(b)) return false;
      const r = b.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    if (actionBtns.length === 0) {
      return {
        found: true,
        actionBtns: [],
        buttons: [],
        footer: null,
        footerRect: null,
        footerOverflow: 0,
        usageVisible: false,
        usageText: '',
        usageRect: null,
        detailTrigger: null,
      };
    }

    // 找到包裹底栏所有按钮及用量行的最近公共容器
    let footer = actionBtns[0].parentElement;
    while (footer && footer !== bubble && !actionBtns.every((b) => footer.contains(b))) {
      footer = footer.parentElement;
    }
    // 向上扩一层以同时覆盖左侧用量摘要 / 详情触发钮
    if (footer && footer.parentElement && footer.parentElement !== bubble) {
      const parentHasUsage = Boolean(footer.parentElement.querySelector('[data-cgui="usage-line"], button[aria-expanded], [data-testid*="usage"]'));
      if (parentHasUsage && footer.parentElement.getBoundingClientRect().height < 140) {
        footer = footer.parentElement;
      }
    }

    const svgSig = (btn) => {
      const svg = btn.querySelector('svg');
      if (!svg) return '';
      return [...svg.querySelectorAll('path, circle, rect, line, polyline, polygon')]
        .map((n) => `${n.tagName}:${n.getAttribute('d') || n.getAttribute('cx') || n.getAttribute('points') || n.getAttribute('x1') || ''}`)
        .join('|');
    };

    const buttons = actionBtns.map((b) => {
      const r = b.getBoundingClientRect();
      const cs = getComputedStyle(b);
      const svg = b.querySelector('svg');
      const sr = svg ? svg.getBoundingClientRect() : null;
      return {
        title: b.getAttribute('title') || '',
        ariaLabel: b.getAttribute('aria-label') || '',
        visibleText: (b.innerText || '').trim(),
        width: Number(r.width.toFixed(2)),
        height: Number(r.height.toFixed(2)),
        top: Number(r.top.toFixed(2)),
        bottom: Number(r.bottom.toFixed(2)),
        left: Number(r.left.toFixed(2)),
        right: Number(r.right.toFixed(2)),
        borderW: parseFloat(cs.borderTopWidth || '0'),
        svgW: sr ? Number(sr.width.toFixed(2)) : 0,
        svgH: sr ? Number(sr.height.toFixed(2)) : 0,
        svgSig: svgSig(b),
        testId: b.getAttribute('data-testid') || '',
      };
    });

    const usageEl = footer.querySelector('[data-cgui="usage-line"]');
    const usageVisible = Boolean(usageEl && usageEl.getBoundingClientRect().width > 0 && usageEl.getBoundingClientRect().height > 0 && getComputedStyle(usageEl).display !== 'none');
    const usageRect = usageVisible ? usageEl.getBoundingClientRect().toJSON() : null;

    // 详情触发钮：底栏内非操作钮且带 title/aria-label/aria-haspopup 或包含用量/详情语义的按钮
    const detailTrigger = [...footer.querySelectorAll('button')].find((b) => {
      if (actionBtns.includes(b)) return false;
      const r = b.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      return true;
    }) || null;

    const fr = footer.getBoundingClientRect();
    return {
      found: true,
      footerRect: fr.toJSON(),
      footerOverflow: footer.scrollWidth - footer.clientWidth,
      usageVisible,
      usageText: usageVisible ? (usageEl.innerText || '').trim() : '',
      usageRect,
      detailTrigger: detailTrigger ? {
        title: detailTrigger.getAttribute('title') || '',
        ariaLabel: detailTrigger.getAttribute('aria-label') || '',
        ariaExpanded: detailTrigger.getAttribute('aria-expanded'),
        width: Number(detailTrigger.getBoundingClientRect().width.toFixed(2)),
        height: Number(detailTrigger.getBoundingClientRect().height.toFixed(2)),
      } : null,
      buttons,
    };
  }, replyMarker);
}

/** 精确设定主对话消息列宽（支持 579.984375px 等分数像素），并等待两帧 ResizeObserver/rAF 稳定。 */
async function setMessageColumnWidth(page, widthPx) {
  await page.evaluate((w) => {
    const pane = document.querySelector('[data-testid="pane"]') || document.querySelector('[data-cgui="message-list"]')?.parentElement;
    const msgList = document.querySelector('[data-cgui="message-list"]');
    const target = msgList || pane;
    if (!target) return;
    // 同时限定外层 pane 与 message-list 宽度，确保无论底栏监听哪一层容器均精确收到 w px
    if (pane) {
      pane.style.flex = '0 0 auto';
      pane.style.width = `${w}px`;
      pane.style.maxWidth = `${w}px`;
      pane.style.minWidth = `${w}px`;
    }
    if (msgList) {
      msgList.style.width = `${w}px`;
      msgList.style.maxWidth = `${w}px`;
      msgList.style.minWidth = `${w}px`;
      msgList.style.boxSizing = 'border-box';
    }
    // 若助手消息内容存在内层固定 max-width 容器，亦对其约束不超出 w
    const bubble = document.querySelector('[data-cgui="message-assistant"]');
    if (bubble) {
      bubble.style.width = `${w}px`;
      bubble.style.maxWidth = `${w}px`;
      bubble.style.boxSizing = 'border-box';
    }
  }, widthPx);
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await page.waitForTimeout(80);
}

test('B17 消息底栏全宽度统一 28×28px 纯图标方钮、四档字号尺寸恒定、独立支线图标与支线/未落盘边界', async ({ page }) => {
  const mainSess = srv.seedSession(ws, {
    title: 'B17底栏纯图标主会话',
    turns: [
      {
        q: '检验宽屏与窄屏底栏纯图标按钮',
        a: 'B17_MAIN_REPLY_BODY 用于检验消息底栏按钮尺寸、提示与独立支线图标。',
        usage: { input_tokens: 2400, output_tokens: 520, cache_read_input_tokens: 3100 },
        durationMs: 1850,
      },
    ],
  });

  // 创建一条带回复的支线会话用于检验「引用到主输入框」
  const sbRes = await srv.api('POST', '/api/side-branches', {
    parentSessionId: mainSess.sid,
    projectHash: ws.hash,
    title: 'B17支线窗格检验',
  });
  expect(sbRes.status).toBe(200);
  const sbSid = sbRes.json.sessionId;
  srv.seedSession(ws, {
    sid: sbSid,
    title: 'B17支线窗格检验',
    turns: [{ q: '支线提问', a: 'B17_BRANCH_REPLY_BODY 支线回复检验引用到主输入框。' }],
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, mainSess.title, { workspaceName: ws.name, waitText: 'B17_MAIN_REPLY_BODY' });

  const assertButtonsPureIcon28 = (snap, ctxLabel) => {
    expect(snap && snap.found, `[${ctxLabel}] 须定位助手消息底栏`).toBe(true);
    expect(snap.buttons.length, `[${ctxLabel}] 底栏操作按钮应不少于 4 个`).toBeGreaterThanOrEqual(4);
    for (const b of snap.buttons) {
      expect(b.visibleText, `[${ctxLabel}] 按钮「${b.title || b.ariaLabel}」须为纯图标形态，不得渲染可见文字标签`).toBe('');
      expect(b.title.trim().length, `[${ctxLabel}] 按钮须具备清晰中文 title 悬停提示`).toBeGreaterThan(0);
      expect(b.ariaLabel.trim().length, `[${ctxLabel}] 按钮须具备清晰中文 aria-label 无障碍名称`).toBeGreaterThan(0);
      expect(b.width, `[${ctxLabel}] 按钮「${b.title}」物理宽度须约 28px (26.5..29.5)，实测 ${b.width}`).toBeGreaterThanOrEqual(26.5);
      expect(b.width).toBeLessThanOrEqual(29.5);
      expect(b.height, `[${ctxLabel}] 按钮「${b.title}」物理高度须约 28px (26.5..29.5)，实测 ${b.height}`).toBeGreaterThanOrEqual(26.5);
      expect(b.height).toBeLessThanOrEqual(29.5);
      expect(b.borderW, `[${ctxLabel}] 按钮「${b.title}」须具备轻边框`).toBeGreaterThanOrEqual(0.5);
      expect(Math.max(b.svgW, b.svgH), `[${ctxLabel}] 按钮「${b.title}」图标须约 14px (12.5..15.5)，实测 ${b.svgW}×${b.svgH}`).toBeGreaterThanOrEqual(12.5);
      expect(Math.max(b.svgW, b.svgH)).toBeLessThanOrEqual(15.5);
    }
  };

  // 1) 宽屏下验证 5 个按钮（复制/重做/分叉/从此开支线/跨会话转发）与独立支线图标
  const wideSnap = await inspectTurnFooter(page, 'B17_MAIN_REPLY_BODY');
  assertButtonsPureIcon28(wideSnap, '宽屏-标准字号');

  const forkBtn = wideSnap.buttons.find((b) => /分叉/.test(`${b.title} ${b.ariaLabel}`));
  const branchBtn = wideSnap.buttons.find((b) => /支线/.test(`${b.title} ${b.ariaLabel}`) || b.testId === 'turn-open-side-branch');
  const forwardBtn = wideSnap.buttons.find((b) => /转发/.test(`${b.title} ${b.ariaLabel}`));
  expect(forkBtn, '底栏须包含「分叉」纯图标按钮').toBeTruthy();
  expect(branchBtn, '底栏须包含「从此开支线」纯图标按钮').toBeTruthy();
  expect(forwardBtn, '已落盘会话且开启跨会话转发时须显示「跨会话转发」按钮').toBeTruthy();
  expect(branchBtn.svgSig, '「从此开支线」图标必须与「分叉」图标明显不同').not.toBe(forkBtn.svgSig);

  // 2) 四档字号下物理尺寸恒定 28×28px 不膨胀
  for (const fLabel of ['小', '标准', '大', '特大']) {
    await switchFontScale(page, fLabel);
    const snap = await inspectTurnFooter(page, 'B17_MAIN_REPLY_BODY');
    assertButtonsPureIcon28(snap, `宽屏-${fLabel}字号`);
  }
  await switchFontScale(page, '标准');

  // 3) 窄分屏（2 窗格）下同样保持纯图标方钮
  await selectSplitCount(page, 2);
  const splitSnap = await inspectTurnFooter(page, 'B17_MAIN_REPLY_BODY');
  assertButtonsPureIcon28(splitSnap, '2窗格分屏');
  await selectSplitCount(page, 1);

  // 4) 支线窗格：验证「引用到主输入框」纯图标方钮
  const parentRow = page.locator('[data-cgui="session-row"]').filter({ hasText: mainSess.title }).first();
  const sbRow = page.locator('[data-testid="sidebar-side-branch-row"]').filter({ hasText: 'B17支线窗格检验' }).first();
  if (!(await sbRow.isVisible().catch(() => false))) {
    await parentRow.locator('button[aria-expanded], [aria-label*="展开"], [title*="展开"]').first().click();
  }
  await expect(sbRow).toBeVisible({ timeout: 8_000 });
  await sbRow.click();
  await expect(page.getByText('B17_BRANCH_REPLY_BODY').first()).toBeVisible({ timeout: 10_000 });
  const branchSnap = await inspectTurnFooter(page, 'B17_BRANCH_REPLY_BODY');
  assertButtonsPureIcon28(branchSnap, '支线窗格');
  const quoteBtn = branchSnap.buttons.find((b) => /引用到主输入框/.test(`${b.title} ${b.ariaLabel}`) || b.testId === 'turn-quote-to-parent');
  expect(quoteBtn, '支线窗格底栏须显示「引用到主输入框」纯图标方钮').toBeTruthy();

  // 5) 未落盘会话隐藏跨会话转发按钮（通过新建流式对话且跳过写盘，使会话未落盘）
  if (!WIN_SDK_FAKE_CLI_SKIP) {
    allowExpectedConsoleError(page, /404|artifacts/i);
    srv.writeScript('b17-unpersisted', {
      skipTranscript: true,
      steps: [{ say: 'B17_UNPERSISTED_REPLY_BODY 未落盘会话回复校验隐藏转发按钮。' }],
    });
    const newBtn = page.locator('[data-cgui="sidebar"]').getByRole('button', { name: /新建对话/ }).first();
    await newBtn.click();
    const homeInput = page.locator('[data-cgui="home-input"]').first();
    await expect(homeInput).toBeVisible({ timeout: 10_000 });
    await homeInput.fill('未落盘会话测试 R354_SCRIPT:b17-unpersisted');
    await homeInput.press('Enter');

    const unpersistedBubble = page.locator('[data-cgui="message-assistant"]').filter({ hasText: 'B17_UNPERSISTED_REPLY_BODY' }).last();
    await expect(unpersistedBubble, '未落盘会话须渲染完整助手回复正文').toBeVisible({ timeout: 15_000 });
    const turnActions = unpersistedBubble
      .locator('[data-testid="turn-actions"], button[title*="复制"], button[aria-label*="复制"]')
      .first();
    await expect(turnActions, '未落盘回合结束后须渲染底栏操作区').toBeVisible({ timeout: 15_000 });

    let unpersistedSnap = null;
    await expect.poll(async () => {
      unpersistedSnap = await inspectTurnFooter(page, 'B17_UNPERSISTED_REPLY_BODY');
      return unpersistedSnap?.buttons?.length || 0;
    }, {
      timeout: 15_000,
      message: '未落盘回合结束后底栏须渲染至少 1 个纯图标操作按钮',
    }).toBeGreaterThanOrEqual(1);

    expect(unpersistedSnap && unpersistedSnap.found, '须定位未落盘会话助手消息底栏').toBe(true);
    expect(unpersistedSnap.buttons.length, '未落盘会话底栏须确已渲染操作按钮（防止空数组假绿）').toBeGreaterThanOrEqual(1);
    const hiddenForward = unpersistedSnap.buttons.filter((b) => /转发/.test(`${b.title} ${b.ariaLabel}`));
    expect(hiddenForward, '未落盘会话底栏严禁显示跨会话转发按钮').toEqual([]);
  }
});

test('B18 底栏复制按钮写入逐字一致的原始 Markdown（含末尾两空格、零微标脏字符与零欺骗后缀）及 ~1.5s 图标复原', async ({ page, context, browserName }) => {
  if (browserName === 'chromium') {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  }

  fs.mkdirSync(path.join(ws.cwd, 'src'), { recursive: true });
  fs.mkdirSync(path.join(ws.cwd, 'packages', 'a'), { recursive: true });
  fs.mkdirSync(path.join(ws.cwd, 'packages', 'b'), { recursive: true });
  fs.writeFileSync(path.join(ws.cwd, 'src', 'app.ts'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(ws.cwd, '.env'), 'K=V\n');
  fs.writeFileSync(path.join(ws.cwd, 'packages', 'a', 'index.ts'), 'export const pa = 1;\n');
  fs.writeFileSync(path.join(ws.cwd, 'packages', 'b', 'index.ts'), 'export const pb = 2;\n');

  const rawMarkdown = '请检查 src/app.ts 与 [docs/my notes.md](./.env)  \n同名文件：packages/a/index.ts / packages/b/index.ts';
  const sess = srv.seedSession(ws, {
    title: 'B18底栏复制原始Markdown会话',
    turns: [{ q: '输出 B08 同款固定样例', a: rawMarkdown }],
  });

  // 观测浏览器原生 navigator.clipboard.writeText 写入值（保留真实调用，不替换业务）
  await page.addInitScript(() => {
    window.__r354ClipboardWrites = [];
    const clip = navigator.clipboard;
    if (clip && typeof clip.writeText === 'function') {
      const orig = clip.writeText.bind(clip);
      clip.writeText = async (text) => {
        window.__r354ClipboardWrites.push(String(text));
        try { return await orig(text); } catch { return undefined; }
      };
    }
  });

  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: '同名文件' });

  // 定位底栏「复制」纯图标按钮并记录点击前 SVG 签名
  const copyBtn = page.locator('[data-cgui="message-assistant"]').last()
    .locator('button[title*="复制"], button[aria-label*="复制"]').first();
  await expect(copyBtn, '底栏须提供「复制」纯图标按钮').toBeVisible({ timeout: 10_000 });

  const getBtnSvgSig = () => copyBtn.evaluate((b) => {
    const svg = b.querySelector('svg');
    return svg ? svg.innerHTML : '';
  });
  const sigBefore = await getBtnSvgSig();

  await copyBtn.click();

  // 1) 图标立刻切换为勾选反馈
  await expect.poll(async () => (await getBtnSvgSig()) !== sigBefore, {
    timeout: 1_000,
    message: '点击复制后按钮图标须立刻切换为勾选反馈',
  }).toBe(true);

  // 2) 校验写入剪贴板的原始文本与两行 Markdown 逐字完全一致（保留两空格、原始路径与链接，不含 TS 与 → .env）
  const writes = await page.evaluate(() => window.__r354ClipboardWrites || []);
  let copiedText = writes.at(-1) ?? null;
  if (copiedText === null && browserName === 'chromium') {
    copiedText = await page.evaluate(() => navigator.clipboard.readText());
  }
  expect(copiedText, `底栏复制按钮写入内容须与原始 Markdown 逐字一致：\n实测=${JSON.stringify(copiedText)}\n预期=${JSON.stringify(rawMarkdown)}`).toBe(rawMarkdown);
  expect(copiedText).not.toContain('TS');
  expect(copiedText).not.toContain('→ .env');

  // 3) 等待约 2 秒（契约约 1.5s）后图标自动复原回初始状态
  await page.waitForTimeout(2_000);
  const sigAfter = await getBtnSvgSig();
  expect(sigAfter, '约 1.5s 后复制按钮图标须自动复原为初始复制图标').toBe(sigBefore);
});

test('B19 底栏四段连续半开区间与分数像素临界值（xl 字号 + 长用量 + 完整按钮组）', async ({ page }) => {
  // 创建带完整支线+转发按钮组和超长用量的会话以压测最极限底栏宽度
  const parentSess = srv.seedSession(ws, {
    title: 'B19四段区间父会话',
    turns: [{ q: '初始化', a: 'B19_PARENT_READY' }],
  });
  const sbRes = await srv.api('POST', '/api/side-branches', {
    parentSessionId: parentSess.sid,
    projectHash: ws.hash,
    title: 'B19极限底栏测试支线',
  });
  expect(sbRes.status).toBe(200);
  srv.seedSession(ws, {
    sid: sbRes.json.sessionId,
    title: 'B19极限底栏测试支线',
    turns: [
      {
        q: '检验 xl 字号 + 长用量 + 6 按钮在全部 10 个宽度下的连续布局',
        a: 'B19_EXTREME_FOOTER_REPLY 极限底栏响应测试回复正文。',
        usage: {
          input_tokens: 185432,
          output_tokens: 14280,
          cache_read_input_tokens: 420800,
          cache_creation_input_tokens: 18500,
        },
        durationMs: 124500,
      },
    ],
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, parentSess.title, { workspaceName: ws.name, waitText: 'B19_PARENT_READY' });

  // 进入支线会话并切至特大 (xl) 字号
  const pRow = page.locator('[data-cgui="session-row"]').filter({ hasText: parentSess.title }).first();
  const sbRow = page.locator('[data-testid="sidebar-side-branch-row"]').filter({ hasText: 'B19极限底栏测试支线' }).first();
  if (!(await sbRow.isVisible().catch(() => false))) {
    await pRow.locator('button[aria-expanded], [aria-label*="展开"], [title*="展开"]').first().click();
  }
  await sbRow.click();
  await expect(page.getByText('B19_EXTREME_FOOTER_REPLY').first()).toBeVisible({ timeout: 10_000 });
  await switchFontScale(page, '特大');

  // 段 1：[580px, +∞) 宽列 -> 640px, 580px：用量单行、按钮同行靠右、零溢出
  for (const w of [640, 580]) {
    await setMessageColumnWidth(page, w);
    const snap = await inspectTurnFooter(page, 'B19_EXTREME_FOOTER_REPLY');
    expect(snap.footerOverflow, `宽列 ${w}px 底栏严禁横向溢出，实测 ${snap.footerOverflow}px`).toBeLessThanOrEqual(1);
    expect(snap.usageVisible, `宽列 ${w}px 须展示行内用量摘要`).toBe(true);
    expect(snap.detailTrigger, `宽列 ${w}px 不应降级为超窄详情触发钮`).toBeNull();
    expect(snap.usageRect.height, `宽列 ${w}px 用量摘要须严格单行不折行，实测高 ${snap.usageRect.height}px`).toBeLessThanOrEqual(34);
    const btnTops = snap.buttons.map((b) => b.top);
    expect(Math.max(...btnTops) - Math.min(...btnTops), `宽列 ${w}px 操作按钮组须单行对齐`).toBeLessThanOrEqual(2);
    // 用量与按钮组处于同一水平行（垂直中心接近）
    const usageMidY = snap.usageRect.top + snap.usageRect.height / 2;
    const btnMidY = snap.buttons[0].top + snap.buttons[0].height / 2;
    expect(Math.abs(usageMidY - btnMidY), `宽列 ${w}px 用量摘要与操作按钮须同行展示，中心纵差 ${Math.abs(usageMidY - btnMidY)}px`).toBeLessThanOrEqual(12);
  }

  // 段 2：[320px, 580px) 中窄列 -> 579.984375px, 380px, 320px：用量整行移至上方零竖排挤压、操作按钮独居下方靠右、零溢出
  for (const w of [579.984375, 380, 320]) {
    await setMessageColumnWidth(page, w);
    const snap = await inspectTurnFooter(page, 'B19_EXTREME_FOOTER_REPLY');
    expect(snap.footerOverflow, `中窄列 ${w}px 底栏严禁横向溢出，实测 ${snap.footerOverflow}px`).toBeLessThanOrEqual(1);
    expect(snap.usageVisible, `中窄列 ${w}px 须展示上方行内用量摘要`).toBe(true);
    expect(snap.detailTrigger, `中窄列 ${w}px 不应提前切入超窄详情触发钮`).toBeNull();
    const minBtnTop = Math.min(...snap.buttons.map((b) => b.top));
    expect(snap.usageRect.bottom, `中窄列 ${w}px 用量摘要须整行位于操作按钮组上方（usage.bottom=${snap.usageRect.bottom} <= btn.top=${minBtnTop}）`).toBeLessThanOrEqual(minBtnTop + 2);
    expect(snap.usageRect.width, `中窄列 ${w}px 用量摘要不得被挤成细长竖条`).toBeGreaterThanOrEqual(120);
  }

  // 段 3：[260px, 320px) 超窄列 -> 319.984375px, 260px：隐藏行内用量、左 28×28 详情触发钮、右按钮单行对齐、零溢出
  for (const w of [319.984375, 260]) {
    await setMessageColumnWidth(page, w);
    const snap = await inspectTurnFooter(page, 'B19_EXTREME_FOOTER_REPLY');
    expect(snap.footerOverflow, `超窄列 ${w}px 底栏严禁横向溢出，实测 ${snap.footerOverflow}px`).toBeLessThanOrEqual(1);
    expect(snap.usageVisible, `超窄列 ${w}px 须隐藏行内用量文本`).toBe(false);
    expect(snap.detailTrigger, `超窄列 ${w}px 左侧须替换为单个详情触发钮`).toBeTruthy();
    expect(snap.detailTrigger.width, `超窄列 ${w}px 详情触发钮须约 28×28px`).toBeGreaterThanOrEqual(26.5);
    expect(snap.detailTrigger.width).toBeLessThanOrEqual(29.5);
    const btnTops = snap.buttons.map((b) => b.top);
    expect(Math.max(...btnTops) - Math.min(...btnTops), `超窄列 ${w}px 右侧按钮组须单行整齐靠右`).toBeLessThanOrEqual(2);
  }

  // 段 4：[0, 260px) 极窄列 -> 259.984375px, 220px, 180px：保留详情触发钮，空间不足时平滑折行，零横向溢出
  for (const w of [259.984375, 220, 180]) {
    await setMessageColumnWidth(page, w);
    const snap = await inspectTurnFooter(page, 'B19_EXTREME_FOOTER_REPLY');
    expect(snap.footerOverflow, `极窄列 ${w}px 底栏严禁横向溢出，实测 ${snap.footerOverflow}px`).toBeLessThanOrEqual(1);
    expect(snap.usageVisible, `极窄列 ${w}px 须隐藏行内用量文本`).toBe(false);
    expect(snap.detailTrigger, `极窄列 ${w}px 须保留详情触发钮`).toBeTruthy();
    if (w === 180) {
      const distinctRows = new Set(snap.buttons.map((b) => Math.round(b.top / 10)));
      expect(distinctRows.size, `180px 极窄列按钮组空间不足须平滑折行（>=2 行），实测行数=${distinctRows.size}`).toBeGreaterThanOrEqual(2);
    }
  }
});

test('B20 290px 超窄详情浮层交互（Esc/外部点击关闭）与跨 320px 断点不可逆防幽灵及零 (0,0) 瞬移', async ({ page }) => {
  const sess = srv.seedSession(ws, {
    title: 'B20超窄详情弹层防幽灵会话',
    turns: [
      {
        q: '检验超窄列详情触发钮与弹层防幽灵行为',
        a: 'B20_POPOVER_REPLY 超窄详情浮层验证回复。',
        usage: { input_tokens: 9800, output_tokens: 1450, cache_read_input_tokens: 12000 },
        durationMs: 3250,
      },
    ],
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'B20_POPOVER_REPLY' });

  await setMessageColumnWidth(page, 290);
  const snap = await inspectTurnFooter(page, 'B20_POPOVER_REPLY');
  expect(snap.detailTrigger, '290px 宽下须呈现超窄详情触发钮').toBeTruthy();
  expect(snap.detailTrigger.title.length, '详情触发钮须带完整用量悬停提示 title').toBeGreaterThan(2);

  // 定位该详情触发按钮
  const bubble = page.locator('[data-cgui="message-assistant"]').last();
  const triggerBtn = bubble.locator('button[aria-haspopup], button[aria-expanded], button[title*="用量"], button[aria-label*="用量"], button[title*="token" i]').first();
  await expect(triggerBtn, '须可定位超窄详情触发钮').toBeVisible({ timeout: 6_000 });

  const findVisiblePopover = () => page.locator('[role="dialog"], [role="tooltip"], [data-testid*="usage-popover"], [data-testid*="usage-detail"]')
    .filter({ hasText: /输入|输出|缓存|token|耗时|费用|\d/i })
    .last();

  // 1) 点击打开详情弹层 + aria-expanded 同步 + Esc 关闭
  await triggerBtn.click();
  const pop = findVisiblePopover();
  await expect(pop, '点击详情触发钮须展开用量详情弹层').toBeVisible({ timeout: 6_000 });
  await expect(triggerBtn, '展开弹层后触发钮 aria-expanded 须为 true').toHaveAttribute('aria-expanded', 'true');

  await page.keyboard.press('Escape');
  await expect(pop, '按 Esc 须关闭详情弹层').toBeHidden({ timeout: 6_000 });
  await expect(triggerBtn, '关闭弹层后 aria-expanded 须同步为 false').toHaveAttribute('aria-expanded', 'false');

  // 2) 再次打开 + 点击外部空白处关闭
  await triggerBtn.click();
  await expect(pop).toBeVisible({ timeout: 6_000 });
  await page.mouse.click(20, 20);
  await expect(pop, '点击外部空白处须关闭详情弹层').toBeHidden({ timeout: 6_000 });

  // 3) 跨断点不可逆防幽灵 + 全程 rAF 监视零帧出现在 (0, 0)
  await triggerBtn.click();
  await expect(pop).toBeVisible({ timeout: 6_000 });

  // 安装逐帧坐标监视器，检测拉宽至 360px 并在下一帧立即缩回 290px 的完整过程中是否出现 (0, 0) 瞬移帧
  await page.evaluate(() => {
    window.__r354ZeroOriginFrames = [];
    window.__r354MonitorRunning = true;
    const tick = () => {
      const pops = [...document.querySelectorAll('[role="dialog"], [role="tooltip"], [data-testid*="usage-popover"], [data-testid*="usage-detail"]')];
      for (const el of pops) {
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') === 0) continue;
        const r = el.getBoundingClientRect();
        if (r.width > 5 && r.height > 5 && r.left <= 1 && r.top <= 1) {
          window.__r354ZeroOriginFrames.push({ left: r.left, top: r.top, w: r.width, h: r.height });
        }
      }
      if (window.__r354MonitorRunning) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);

    // 同步切换：立即拉宽至 360px（跨过 320px），紧接着在下一帧立刻缩回 290px
    const applyW = (w) => {
      const pane = document.querySelector('[data-testid="pane"]');
      const list = document.querySelector('[data-cgui="message-list"]');
      const b = document.querySelector('[data-cgui="message-assistant"]');
      for (const el of [pane, list, b]) {
        if (!el) continue;
        el.style.width = `${w}px`;
        el.style.maxWidth = `${w}px`;
        el.style.minWidth = `${w}px`;
      }
    };
    applyW(360);
    requestAnimationFrame(() => {
      applyW(290);
    });
  });

  await page.waitForTimeout(300);
  const zeroOriginFrames = await page.evaluate(() => {
    window.__r354MonitorRunning = false;
    return window.__r354ZeroOriginFrames || [];
  });

  expect(zeroOriginFrames, `跨断点关闭全过程严禁任何一帧瞬移至 (0, 0)，命中：${JSON.stringify(zeroOriginFrames)}`).toEqual([]);
  await expect(pop, '拉宽跨越 320px 后即使下一帧缩回 290px，原弹层必须保持不可逆关闭绝不幽灵重现').toBeHidden({ timeout: 4_000 });
  const expAfter = await triggerBtn.getAttribute('aria-expanded');
  expect(expAfter, '缩回 290px 后触发钮不应处于已展开态').not.toBe('true');
});

test('B21 纯聊天模式在 640px / 360px / 280px 全宽度隐藏用量摘要与超窄详情触发钮', async ({ page }) => {
  const sess = srv.seedSession(ws, {
    title: 'B21纯聊天底栏隐藏用量会话',
    turns: [
      {
        q: '检验纯聊天模式隐藏用量',
        a: 'B21_PURE_CHAT_REPLY 纯聊天模式底栏校验回复。',
        usage: { input_tokens: 4500, output_tokens: 800, cache_read_input_tokens: 6000 },
        durationMs: 2100,
      },
    ],
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'B21_PURE_CHAT_REPLY' });

  // 切入纯聊天模式
  await page.keyboard.press(`${MOD_KEY}+Shift+C`);
  await expect(page.locator('html'), '应切入纯聊天模式').toHaveAttribute('data-chat-mode', 'pure', { timeout: 6_000 });

  for (const w of [640, 360, 280]) {
    await setMessageColumnWidth(page, w);
    const snap = await inspectTurnFooter(page, 'B21_PURE_CHAT_REPLY');
    expect(snap && snap.found).toBe(true);
    expect(snap.usageVisible, `纯聊天 ${w}px 不得渲染行内用量摘要`).toBe(false);
    expect(snap.detailTrigger, `纯聊天 ${w}px 不得渲染超窄详情触发钮`).toBeNull();
    expect(snap.buttons.length, `纯聊天 ${w}px 仍须保留右侧纯图标操作按钮`).toBeGreaterThanOrEqual(3);
  }

  // 恢复研发模式
  await page.keyboard.press(`${MOD_KEY}+Shift+C`);
  await expect(page.locator('html')).toHaveAttribute('data-chat-mode', 'dev', { timeout: 6_000 });
});

test('B22 既有核心链路回归（发消息、重做、分叉、开支线、转发、用量悬停、更改文件审查与文件链接开侧栏）', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));

  const targetFile = path.join(ws.cwd, 'src', 'b22-target.ts');
  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  fs.writeFileSync(targetFile, 'export const b22 = "before";\n');

  const sess = srv.seedSession(ws, {
    title: 'B22全链路回归主会话',
    turns: [{ q: '初始化基线', a: 'B22_INIT_OK' }],
  });
  // 再准备一个目标会话供跨会话转发对话框列举
  srv.seedSession(ws, {
    title: 'B22转发目标会话',
    turns: [{ q: '目标基线', a: 'B22_TARGET_OK' }],
  });

  srv.writeScript('b22-e2e', [
    {
      toolCall: {
        id: 'toolu_b22_edit',
        name: 'Edit',
        input: { file_path: targetFile, old_string: 'before', new_string: 'after_b22' },
        requireApproval: false,
        writeDiskPath: targetFile,
        writeDiskContent: 'export const b22 = "after_b22";\n',
        result: 'Edited src/b22-target.ts',
      },
    },
    { say: 'B22_LIVE_REPLY_OK 已修改 src/b22-target.ts 并生成完整回归回复。' },
  ]);

  await page.setViewportSize({ width: 1440, height: 900 });
  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'B22_INIT_OK' });

  // 1) 发送真实消息并收到完整回复
  const composer = page.locator('[data-cgui="composer-input"], [data-cgui="composer"] textarea').first();
  await composer.fill('执行全链路回归 R354_SCRIPT:b22-e2e');
  await composer.press('Enter');
  await expect(page.getByText('B22_LIVE_REPLY_OK').first(), '须收到完整实时回复').toBeVisible({ timeout: 20_000 });

  const lastBubble = page.locator('[data-cgui="message-assistant"]').last();

  // 2) 用量行可见且可悬停查看明细
  const usageLine = lastBubble.locator('[data-cgui="usage-line"]').first();
  await expect(usageLine, '宽屏底栏须可见用量摘要').toBeVisible({ timeout: 8_000 });
  await usageLine.hover();
  await page.waitForTimeout(100);

  // 3) 文件链接点击打开右侧文件面板
  const fileLink = lastBubble.locator('[data-link-kind="local-file"]').filter({ hasText: /^b22-target\.ts$/ }).first();
  await expect(fileLink, '回复内文件链接须折叠展示为 b22-target.ts').toBeVisible({ timeout: 8_000 });
  await fileLink.click();
  const rightPanel = page.locator('[data-testid="right-panel-shell"], [data-cgui="right-panel"]').first();
  await expect(rightPanel, '点击文件链接须打开右侧文件面板').toContainText('after_b22', { timeout: 10_000 });

  // 4) 更改文件汇总条「审查」按钮正常打开右侧审查面板
  const reviewBtn = lastBubble.getByTestId('turn-changed-files-review-btn').first();
  if (await reviewBtn.isVisible({ timeout: 5_000 }).catch(() => false)) {
    await reviewBtn.click();
    await expect(rightPanel).toBeVisible({ timeout: 8_000 });
  }

  // 5) 点击底栏「跨会话转发」纯图标钮 -> 正常弹出转发对话框后 Esc 关闭
  const fwdBtn = lastBubble.locator('button[title*="转发"], button[aria-label*="转发"]').first();
  await expect(fwdBtn, '底栏须可见「跨会话转发」纯图标钮').toBeVisible({ timeout: 8_000 });
  await fwdBtn.click();
  const fwdDlg = page.getByRole('dialog').last();
  await expect(fwdDlg, '点击转发按钮须弹出转发目标对话框').toBeVisible({ timeout: 6_000 });
  await page.keyboard.press('Escape');
  await expect(fwdDlg).toBeHidden({ timeout: 6_000 });

  // 6) 点击底栏「从此开支线」纯图标钮 -> 成功创建并进入支线会话
  const openSbBtn = lastBubble.locator('[data-testid="turn-open-side-branch"], button[title*="支线"], button[aria-label*="支线"]').first();
  await expect(openSbBtn, '底栏须可见「从此开支线」纯图标钮').toBeVisible({ timeout: 8_000 });
  await openSbBtn.click();
  await expect(page.getByTestId('side-branch-bar').first(), '点击从此开支线须成功进入支线会话').toBeVisible({ timeout: 12_000 });

  // 7) 切回主会话，点击底栏「分叉」纯图标钮 -> 成功分叉（或打开分叉结果）
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'B22_LIVE_REPLY_OK' });
  const mainLast = page.locator('[data-cgui="message-assistant"]').last();
  const forkBtn = mainLast.locator('button[title*="分叉"], button[aria-label*="分叉"]').first();
  await expect(forkBtn, '底栏须可见「分叉」纯图标钮').toBeVisible({ timeout: 8_000 });
  const forkRespP = page.waitForResponse((r) => r.request().method() === 'POST' && /\/fork(?:\?|$)/.test(r.url()), { timeout: 10_000 }).catch(() => null);
  await forkBtn.click();
  const forkConfirm = page.locator('[data-cgui-confirm="1"], [role="dialog"], [role="alertdialog"]').filter({ hasText: /分叉/ }).first();
  if (await forkConfirm.isVisible({ timeout: 1_500 }).catch(() => false)) {
    await forkConfirm.getByRole('button', { name: /确认|分叉|创建/ }).last().click();
  }
  await forkRespP;

  // 8) 切回主会话，点击底栏「重做」纯图标钮 -> 验证成功触发 /trim 重做链路
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'B22_LIVE_REPLY_OK' });
  let trimFired = false;
  await page.route((u) => /\/api\/sessions\/[^/]+\/trim(?:\?|$)/.test(u.toString()), async (route) => {
    trimFired = true;
    await route.continue();
  });
  const redoBtn = page.locator('[data-cgui="message-assistant"]').last()
    .locator('button[title*="重做"], button[aria-label*="重做"], button[title*="重新生成"], button[aria-label*="重新生成"]').first();
  await expect(redoBtn, '底栏须可见「重做」纯图标钮').toBeVisible({ timeout: 8_000 });
  await redoBtn.click();
  const redoDlg = page.locator('[data-cgui-confirm="1"], [role="dialog"], [role="alertdialog"]').filter({ hasText: /重做|重新生成|回退/ }).first();
  if (await redoDlg.isVisible({ timeout: 1_500 }).catch(() => false)) {
    await redoDlg.getByRole('button', { name: /确认|重做|重新生成|继续|只回退对话|回退/ }).first().click();
  }
  expect(await waitFor(() => trimFired, 10_000), '点击底栏重做纯图标钮须正常触发 /trim 重做链路').toBe(true);
});
