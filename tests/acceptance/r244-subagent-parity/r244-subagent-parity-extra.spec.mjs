// r244-subagent-parity 补充用例:清单 12(聊天模式)、13(工作流内助手)、15(生成式界面)。
// 依据接口文件「行为清单」与「补充事实」;只通过页面观测(文案 / role / data-* 锚点 / title),沿用 r244-subagent-parity.spec.mjs 的夹具与读数写法。
import { test, expect } from '@playwright/test';
import { seedStatic } from './helpers/fixtures.mjs';
import { seedWorkflow, WF_HINT } from './helpers/extra-fixtures.mjs';
import { USAGE_A, USAGE_B } from './helpers/transcripts.mjs';
import {
  openApp, reloadApp, openWorkspaceGroup, openMonitor, stopBtn, messageList, expandGroup, openSubagentView, uniqueTag, norm,
} from './helpers/runtime.mjs';

const soft = expect.configure({ soft: true });
const PROMPT = 'R244-PROMPT 请去做事';
const TIME_RE = /\b\d{1,2}:\d{2}\b/;
const sessionRows = (page) => page.locator('[data-cgui="session-row"]');

test.beforeEach(async ({ page }) => {
  page.__pageErrors = [];
  page.on('pageerror', (e) => page.__pageErrors.push(String(e && e.message ? e.message : e)));
});
test.afterEach(async ({ page }) => {
  const real = page.__pageErrors.filter((m) => !/due to access control checks/.test(m));
  expect(real, '页面不应有未捕获的错误(pageerror)').toEqual([]);
});

async function clickMarker(page, marker) {
  const rows = sessionRows(page);
  const deadline = Date.now() + 20_000;
  for (;;) {
    const texts = await rows.allInnerTexts();
    const idx = texts.findIndex((t) => t.includes(marker));
    if (idx >= 0) { await rows.nth(idx).click({ timeout: 5_000 }); return; }
    if (Date.now() > deadline) throw new Error(`侧栏里找不到含 ${marker} 的会话行;当前各行 = ${JSON.stringify(texts)}`);
    await page.waitForTimeout(150);
  }
}
async function openWorkspace(page, ctx) {
  await openApp(page);
  await reloadApp(page);
  await openWorkspaceGroup(page, ctx);
}
async function openTwin(page, ctx, lastText) {
  await clickMarker(page, ctx.twin.marker);
  const list = messageList(page).first();
  await expect(list, '孪生主会话的末尾回复应显示').toContainText(lastText, { timeout: 30_000 });
  return list;
}
async function openSub(page, ctx, lastText) {
  await clickMarker(page, ctx.seed.marker);
  await expect(messageList(page).first(), '主会话的末尾回复应显示').toContainText(ctx.doneText, { timeout: 30_000 });
  await expandGroup(page);
  const view = await openSubagentView(page);
  await expect(view, '子代理页里应有子代理的回复').toContainText(lastText, { timeout: 30_000 });
  return view;
}
async function expandCards(scope) {
  const heads = scope.locator('[data-tool-card-head]');
  for (let i = 0; i < await heads.count(); i += 1) {
    const h = heads.nth(i);
    if ((await h.getAttribute('aria-expanded')) !== 'true') await h.click().catch(() => {});
  }
}
async function bubbles(scope) {
  const all = await scope.evaluate((root) => {
    const timeRe = /\b\d{1,2}:\d{2}\b/;
    return [...root.querySelectorAll('[data-turn-role]')].map((el) => {
      const text = (el.innerText || '').replace(/\s+/g, ' ').trim();
      const r = el.getBoundingClientRect();
      const copies = [...el.querySelectorAll('button[title="复制"]')].filter((b) => !b.closest('[data-code-block]'));
      const first = el.querySelector('.markdown-content, [data-strip-item]');
      const c = copies[0] ? copies[0].getBoundingClientRect() : null;
      return {
        role: el.getAttribute('data-turn-role'),
        text,
        time: (text.match(timeRe) || [null])[0],
        copyCount: copies.length,
        copyTopRight: c && first ? (c.top < first.getBoundingClientRect().top && c.left > r.left + r.width / 2) : false,
      };
    });
  });
  return all.filter((b) => !b.text.includes('R244-PROMPT'));
}

// ───────────────────────── L12 ─────────────────────────
/** 顶栏「主题与外观」→「界面」分页 →「聊天模式」开关(接口文件「补充事实」)。 */
async function enableChatMode(page) {
  await page.locator('button[title="主题与外观"]').first().click();
  await page.getByRole('tab', { name: '界面' }).first().click();
  await expect(page.getByText('折叠思考/工具/子代理/技能,只看对话文本'), '「界面」分页里应有「聊天模式」开关及其副标题').toBeVisible({ timeout: 10_000 });
  await page.getByRole('button', { name: /聊天模式/ }).first().click();
  await page.waitForTimeout(300);
  await page.keyboard.press('Escape');
  if (await page.getByRole('tab', { name: '界面' }).first().isVisible().catch(() => false)) await page.locator('button[title="主题与外观"]').first().click();
  await expect(page.getByRole('tab', { name: '界面' }), '设置完聊天模式后应收起「主题与外观」弹层').toHaveCount(0, { timeout: 5_000 });
}
const STEP_LABEL = /执行了\s*(\d+)\s*步操作/;
const bashUse = (id, cmd) => ({ type: 'tool_use', id, name: 'Bash', input: { command: cmd, description: `步骤${id.slice(-1)}` } });
const bashRes = (id, out) => ({ tr: [{ id, content: out, result: { stdout: out, stderr: '', interrupted: false } }] });
const chatEvents = () => [
  { u: PROMPT, t: 0 },
  { a: [{ type: 'text', text: 'R244-CHAT-LEAD 先跑两步' }, bashUse('toolu_r244_cm1', 'echo R244STEP1')], usage: USAGE_A, t: 10 },
  { ...bashRes('toolu_r244_cm1', 'R244STEP1'), t: 12 },
  { a: [bashUse('toolu_r244_cm2', 'echo R244STEP2')], usage: USAGE_B, t: 14 },
  { ...bashRes('toolu_r244_cm2', 'R244STEP2'), t: 16 },
  { a: [{ type: 'text', text: 'R244-CHAT-DONE 做完了' }], usage: USAGE_B, t: 20 },
];
const stepLines = async (scope) => (await scope.innerText()).split('\n').map(norm).filter((l) => /R244STEP|步骤[12]/.test(l));
const GROUP_HEAD = /\d+\s*次工具调用/;
/** 逐层点开并读数:第一层「执行了 N 步操作」→ 第二层工具调用分组头行(「2 次工具调用…」)→ 第三层工具卡。 */
async function foldState(scope) {
  const label = scope.getByText(STEP_LABEL).first();
  const found = await label.waitFor({ state: 'visible', timeout: 12_000 }).then(() => true, () => false);
  if (!found) return { found, n: null, before: await stepLines(scope), heads: [], headsBefore: [], mid: [], after: [], labelGone: null, text: norm((await scope.innerText()).slice(0, 300)) };
  const n = Number(norm(await label.innerText()).match(STEP_LABEL)[1]);
  const before = await stepLines(scope);
  // 第一层:点开「执行了 N 步操作」
  await label.click();
  const labelGone = await scope.getByText(STEP_LABEL).first().waitFor({ state: 'hidden', timeout: 5_000 }).then(() => true, () => false);
  // 第二层:分组头行,默认收起;先读文字与展开状态,再点开
  const headBtns = scope.getByRole('button', { name: GROUP_HEAD });
  await headBtns.first().waitFor({ state: 'visible', timeout: 8_000 }).catch(() => {});
  const headCount = await headBtns.count();
  const heads = [];
  const headsBefore = [];
  for (let i = 0; i < headCount; i += 1) {
    heads.push(norm(await headBtns.nth(i).innerText()));
    headsBefore.push(await headBtns.nth(i).getAttribute('aria-expanded'));
  }
  const mid = await stepLines(scope);
  for (let i = 0; i < headCount; i += 1) {
    if ((await headBtns.nth(i).getAttribute('aria-expanded')) !== 'true') await headBtns.nth(i).click();
  }
  await scope.page().waitForTimeout(500);
  // 第三层:列出的工具卡
  await expandCards(scope);
  await scope.page().waitForTimeout(500);
  return { found, n, before, heads, headsBefore, mid, after: await stepLines(scope), labelGone };
}
test('L12 聊天模式打开时:子代理页的过程折叠成「执行了 N 步操作」,N 与主会话同内容页面相同,点开后展开出同样的步骤', async ({ page }) => {
  const ctx = seedStatic(uniqueTag('t'), { events: chatEvents(), twin: true });
  await openWorkspace(page, ctx);
  // 先在聊天模式关闭时打开子代理页(聊天模式下母会话里的子代理卡片也被折叠),再打开聊天模式。
  const view = await openSub(page, ctx, 'R244-CHAT-DONE');
  await enableChatMode(page);
  await expect(view, '打开聊天模式后子代理页应仍在').toBeVisible();
  const sub = await foldState(view);
  soft(sub.found, `L12 子代理页应有「执行了 N 步操作」折叠行;实际页面开头 = ${sub.text}`).toBe(true);
  soft(sub.before, 'L12 点开之前子代理页里看不到步骤内容').toEqual([]);
  soft(sub.labelGone, 'L12 点开「执行了 N 步操作」后子代理页里该按钮应消失').toBe(true);
  soft(sub.heads.length, `L12 点开第一层后子代理页应出现 1 个工具调用分组头行;实际 ${JSON.stringify(sub.heads)}`).toBe(1);
  soft(sub.headsBefore, 'L12 子代理页的分组头行默认应收起(aria-expanded=false)').toEqual(['false']);
  soft(sub.mid, 'L12 只点开第一层时子代理页里仍看不到步骤内容').toEqual([]);
  soft(sub.after.some((t) => /R244STEP1|步骤1/.test(t)) && sub.after.some((t) => /R244STEP2|步骤2/.test(t)), `L12 逐层点开后子代理页应看到两步;实际 ${JSON.stringify(sub.after)}`).toBe(true);
  // 回母会话,再打开孪生主会话(同一份内容)
  await view.getByRole('button', { name: /R244H/ }).first().click();
  await expect(view, '点标题回到母会话后子代理页应关闭').toHaveCount(0, { timeout: 10_000 });
  const twin = await foldState(await openTwin(page, ctx, 'R244-CHAT-DONE'));
  expect(twin.found, `L12 孪生主会话应有「执行了 N 步操作」折叠行(夹具自检);实际页面开头 = ${twin.text}`).toBe(true);
  expect(twin.before, 'L12 孪生主会话点开之前看不到步骤内容(夹具自检)').toEqual([]);
  expect(twin.labelGone, 'L12 孪生主会话点开「执行了 N 步操作」后该按钮应消失(夹具自检)').toBe(true);
  expect(twin.heads.length, `L12 孪生主会话点开第一层后应出现 1 个工具调用分组头行(夹具自检);实际 ${JSON.stringify(twin.heads)}`).toBe(1);
  expect(twin.heads[0], 'L12 孪生主会话的分组头行文字应含「2 次工具调用」(夹具自检)').toMatch(/2\s*次工具调用/);
  expect(twin.headsBefore, 'L12 孪生主会话的分组头行默认应收起(夹具自检)').toEqual(['false']);
  expect(twin.mid, 'L12 孪生主会话只点开第一层时仍看不到步骤内容(夹具自检)').toEqual([]);
  expect(twin.after.some((t) => /R244STEP1|步骤1/.test(t)) && twin.after.some((t) => /R244STEP2|步骤2/.test(t)), `L12 孪生主会话逐层点开后应看到两步(夹具自检);实际 ${JSON.stringify(twin.after)}`).toBe(true);
  soft(sub.n, 'L12 子代理页的 N 应与主会话同内容页面相同').toBe(twin.n);
  soft(sub.heads, 'L12 子代理页的分组头行文字应与主会话一致').toEqual(twin.heads);
  soft(sub.after, 'L12 逐层点开后展开出的步骤应与主会话一致').toEqual(twin.after);
});

// ───────────────────────── L13 ─────────────────────────
// 暂缺入口:静态历史里工作流卡只显示「此运行未提供进度信息」,监控面板的子代理列表也不列工作流助手;
// 打开入口(工作流卡里的助手行)只在直播 task_progress 带 workflow_progress 表时出现,需要先扩假命令行再确认挂点。见交付报告。
test.fixme('L13 工作流内的助手页面:与普通子代理同样显示回复气泡、时间、复制按钮,并显示「无法单独停止」提示原文', async ({ page }) => {
  const tag = uniqueTag('w');
  const events = [
    { u: `R244-PROMPT 工作流任务 ${tag}`, t: 0 },
    { a: [{ type: 'text', text: 'R244-WF-A1 第一段回复' }], usage: USAGE_A, t: 10 },
    { u: '请继续做事', t: 400 },
    { a: [{ type: 'text', text: 'R244-WF-A2 第二段回复' }], usage: USAGE_B, t: 410 },
  ];
  const ctx = seedWorkflow(tag, { events });
  await openWorkspace(page, ctx);
  await clickMarker(page, ctx.seed.marker);
  await expect(messageList(page).first(), '工作流所在的主会话应显示末尾回复').toContainText(ctx.doneText, { timeout: 30_000 });
  // 工作流内的助手从监控面板的子代理列表里打开(该行以助手的首条指令文字为锚点)
  await openMonitor(page);
  const OPEN = '[title="在母会话窗口里打开这个子代理"]';
  const row = page.locator('div', { hasText: tag }).filter({ has: page.locator(OPEN) }).last();
  await expect(row, `L13 监控面板应列出这个工作流助手(指令含 ${tag})`).toBeVisible({ timeout: 20_000 });
  await row.locator(OPEN).first().click();
  const view = page.locator('[data-cgui="subagent-view"]').filter({ hasText: 'R244-WF-A2' }).first();
  await expect(view, 'L13 应打开工作流助手自己的页面(能看到它的回复)').toBeVisible({ timeout: 20_000 });
  soft(norm(await view.innerText()), 'L13 页面应显示提示原文').toContain(WF_HINT);
  const b = await bubbles(view);
  soft(b.map((x) => x.role), `L13 气泡顺序应是 回复 / 用户 / 回复;实际 ${JSON.stringify(b.map((x) => [x.role, x.text.slice(0, 30)]))}`).toEqual(['turn', 'user', 'turn']);
  const turns = b.filter((x) => x.role === 'turn');
  for (const [i, t] of turns.entries()) {
    soft(t.time, `L13 第 ${i + 1} 个回复气泡应有时间`).toMatch(TIME_RE);
    soft(t.copyCount, `L13 第 ${i + 1} 个回复气泡应恰有 1 个「复制」按钮`).toBe(1);
    soft(t.copyTopRight, `L13 第 ${i + 1} 个回复气泡的复制按钮应在右上`).toBe(true);
  }
  soft(turns[0]?.text, 'L13 第一个回复气泡含第一段文字').toContain('R244-WF-A1');
  soft(turns[1]?.text, 'L13 第二个回复气泡含第二段文字').toContain('R244-WF-A2');
  soft(await view.locator('[data-cgui="usage-line"]').count(), 'L13 两个回合各有一行用量').toBe(2);
});

// ───────────────────────── L15 ─────────────────────────
const UI_LABEL = 'R244重试按钮';
const UI_REPLY = `R244-UI-LEAD 请选择\n\n\`\`\`cgui-ui\n{"items":[{"type":"button","label":"${UI_LABEL}","action":"retry-build"}]}\n\`\`\`\n\nR244-UI-DONE 以上`;
test('L15 子代理页里的生成式界面:画出与主会话同样文字的按钮,主会话里可点,子代理页里不可点', async ({ page }) => {
  const events = [{ u: PROMPT, t: 0 }, { a: [{ type: 'text', text: UI_REPLY }], usage: USAGE_B, t: 10 }];
  const ctx = seedStatic(uniqueTag('t'), { events, twin: true });
  await openWorkspace(page, ctx);
  const twin = await openTwin(page, ctx, 'R244-UI-DONE');
  const twinBtn = twin.getByRole('button', { name: UI_LABEL, exact: true });
  await expect(twinBtn, 'L15 孪生主会话里应画出文字为「R244重试按钮」的按钮(夹具自检)').toHaveCount(1, { timeout: 15_000 });
  const twinText = norm(await twin.innerText());
  expect(twinText, 'L15 孪生主会话里围栏应被画成组件,不应露出规格原文(夹具自检)').not.toContain('retry-build');
  await twinBtn.click({ trial: true, timeout: 5_000 }); // 可点:可见、启用、能接到点击;trial 不真点
  const twinBubbles = (await bubbles(twin)).length;
  const view = await (async () => {
    await clickMarker(page, ctx.seed.marker);
    await expect(messageList(page).first(), '主会话的末尾回复应显示').toContainText(ctx.doneText, { timeout: 30_000 });
    await expandGroup(page);
    const v = await openSubagentView(page);
    await expect(v, '子代理页里应有子代理的回复').toContainText('R244-UI-DONE', { timeout: 30_000 });
    return v;
  })();
  const subBtn = view.getByRole('button', { name: UI_LABEL, exact: true });
  await expect(subBtn, 'L15 子代理页里应画出同样文字的按钮').toHaveCount(1, { timeout: 15_000 });
  soft(norm(await subBtn.innerText()), 'L15 子代理页按钮文字应与主会话一致').toBe(norm(await twinBtn.innerText().catch(() => UI_LABEL)));
  soft(norm(await view.innerText()), 'L15 子代理页里围栏应被画成组件,不应露出规格原文').not.toContain('retry-build');
  const subBefore = (await bubbles(view)).length;
  let clickable = true;
  await subBtn.click({ trial: true, timeout: 2_500 }).catch(() => { clickable = false; });
  soft(clickable, 'L15 子代理页里的按钮不可点(trial 点击应因不可用或接不到点击而失败)').toBe(false);
  await subBtn.click({ force: true, timeout: 3_000 }).catch(() => {});
  await page.waitForTimeout(1500);
  soft(await stopBtn(page).count(), 'L15 强行点子代理页的按钮后,不应触发任何回合(没有停止键)').toBe(0);
  soft((await bubbles(view)).length, 'L15 强行点击后子代理页的气泡数不应变化').toBe(subBefore);
  expect(twinBubbles, 'L15 夹具自检:孪生主会话有 1 个回复气泡').toBe(1);
});
