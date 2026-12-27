// B4 会话绑定(INTERFACE §3.4)。这一组是串扰高危区:历史上出过"异步回调读当前选中会话"的事故。
// 判据统一为:那条 action 消息出现在**点击时那条会话**里,而不是"点完之后当前是哪条"。
//
// ⚠️ 一个会让用例假绿的既有行为(契约 §9.3 末段):代码/预览停靠面板打开且处于分屏时,
// 界面只渲染**当前聚焦的那一个**窗格,此时 [data-testid="pane"] 只有 1 个 ——
// 那种状态下测"A 窗格点按钮别发到 B"根本不是分屏场景。所以每条分屏用例在点击前都
// 复核一次窗格数 ≥ 2;不满足就直接红,不允许悄悄过。
import fs from 'node:fs';
import path from 'node:path';
import { test, expect, TID, COPY, ROOT, ctl, bootUI, modelSays, fence, waitTurnEnd, splitPanes, paneCount, clickSafe, sessionAction } from './harness.js';

const marks = (scope) => scope.getByTestId(TID.actionMsg);
const BTN = { items: [{ type: 'button', label: '触发', action: 'go.here' }] };

// 会话列表的增删改在契约 §9 里**没有**给锚(§9.3 只覆盖设置、队列、窗格),
// 所以这三个动作一律按可访问名找,找不到就说人话,不自己造锚。
async function newSession(page) {
  await clickSafe(page, page.getByRole('button', { name: /^\+$|新建|新会话/ }).first());
  await page.locator('textarea').first().waitFor();
}
async function deleteCurrentSession(page) {
  // §9.7 两步入口:当前会话行已是选中态 → 操作按钮恒显 → 菜单 → session-actions-delete
  await sessionAction(page, 'delete');
  const confirm = page.getByRole('button', { name: /^删除$|^确定$|^确认$/ });
  if (await confirm.count()) await confirm.last().click({ timeout: 4000 }).catch(() => {});
}
/** 侧栏里标题含 text 的那条会话:会话行与它的操作按钮是兄弟元素,取二者共同的父元素。 */
function sessionRow(page, text) {
  return page.locator('[data-cgui="session-row"]').filter({ hasText: text }).first();
}

test('B44 分屏 A/B：在 A 窗格点按钮，消息进 A（与聚焦哪个窗格无关）', async ({ page, app }) => {
  const box = await bootUI(page, app);
  await modelSays(page, app, fence(BTN), { box, prompt: 'SESSION-A' });
  await splitPanes(page);
  const paneA = page.getByTestId(TID.pane).nth(0);
  const paneB = page.getByTestId(TID.pane).nth(1);
  expect(await paneCount(page), '点击前必须真的处于分屏(停靠面板打开时只渲染 1 个窗格,那样测的不是分屏)')
    .toBeGreaterThanOrEqual(2);
  await paneB.click();                                   // 焦点故意放在 B
  await paneA.getByRole('button', { name: '触发' }).click();
  await expect(marks(paneA)).toHaveCount(1, { timeout: 10_000 });
  await expect(marks(paneB), '消息不得跑进 B').toHaveCount(0);
});

test('B45 点完立刻切窗格再切回：消息仍在 A', async ({ page, app }) => {
  const box = await bootUI(page, app);
  await modelSays(page, app, fence(BTN), { box, prompt: 'SESSION-A' });
  await splitPanes(page);
  const [paneA, paneB] = [page.getByTestId(TID.pane).nth(0), page.getByTestId(TID.pane).nth(1)];
  expect(await paneCount(page), '点击前必须真的处于分屏').toBeGreaterThanOrEqual(2);
  await paneA.getByRole('button', { name: '触发' }).click();
  await paneB.click(); await page.waitForTimeout(200); await paneA.click();
  await expect(marks(paneA)).toHaveCount(1, { timeout: 10_000 });
  await expect(marks(paneB)).toHaveCount(0);
});

test('B46 点完立刻删掉该会话：静默丢弃，不进任何其它会话', async ({ page, app }) => {
  const box = await bootUI(page, app);
  await modelSays(page, app, fence(BTN), { box, prompt: 'SESSION-DOOMED' });
  await page.getByRole('button', { name: '触发' }).click();
  await deleteCurrentSession(page);
  await newSession(page);
  await page.waitForTimeout(1500);
  await expect(marks(page), '不得漏进新会话').toHaveCount(0);
  expect(page.__logs.join('\n'), '静默丢弃,不该报错').not.toMatch(/uncaught|pageerror/i);
});

test('B47 【最常见的串扰形态】同窗格点完立刻切到另一条会话：消息进点击时那条', async ({ page, app }) => {
  const box = await bootUI(page, app);
  await modelSays(page, app, fence(BTN), { box, prompt: 'SESSION-ONE' });
  // 先让带按钮的这一回合写完再让会话忙。假 CLI 在回合收尾时才写 assistant 那一行,
  // 回合挂着时会话记录不到 3 行,侧栏把它当空会话滤掉 —— 切走之后就再也切不回来。
  await waitTurnEnd(page);
  // 再发一条挂起的消息让这条会话保持忙,点按钮的消息就进它自己的队列。
  // 这一回合的正文不带围栏,免得页面上出现第二个「触发」。
  await modelSays(page, app, '处理中', { box, prompt: 'SESSION-ONE 忙', hold: true });
  await page.getByRole('button', { name: '触发' }).click();
  await expect(page.getByTestId(TID.feedback).first(), '前提:点击时会话在忙,消息进队列').toContainText(COPY.queued);
  await newSession(page);                                 // 立刻切到另一条会话
  await page.waitForTimeout(1000);
  await expect(marks(page), '绝不能进新会话').toHaveCount(0);
  await expect(page.getByTestId(TID.queueCount), '新会话的队列也不该有东西').toHaveCount(0);
  await sessionRow(page, 'SESSION-ONE').click();          // 从侧栏切回点击时那条
  await expect(page.getByTestId(TID.queueItem), '应当在它自己的队列条里').toHaveCount(1, { timeout: 10_000 });
  ctl.release(app);
  await expect(marks(page)).toHaveCount(1, { timeout: 20_000 });
});

test('B48 在 fork 出来的会话里点历史消息上的按钮：进当前这个 fork 会话', async ({ page, app }) => {
  const box = await bootUI(page, app);
  await modelSays(page, app, fence(BTN), { box, prompt: 'SESSION-ORIGIN' });
  await waitTurnEnd(page);
  const originKey = await page.getByTestId(TID.pane).first().getAttribute('data-owner-key');
  expect(originKey, '窗格上应当带着它所显示会话的标识(data-owner-key)').toBeTruthy();
  // 分叉正在跑的会话会先弹「继续分支」确认。侧栏的「运行中」来自后台状态轮询(1.5 秒一次),
  // 回合结束、停止按钮消失之后还要再等一次轮询才撤下;等这一行不再标「运行中」再分叉。
  const originRow = sessionRow(page, 'SESSION-ORIGIN');
  await expect(originRow.getByText('运行中', { exact: true }), '侧栏这一行不再标运行中').toHaveCount(0, { timeout: 10_000 });
  // 侧栏第一行是 bootUI 放的占位会话,不能取"第一个"操作按钮;在原会话那一行上开菜单。
  await sessionAction(page, 'fork', originRow.locator('xpath=..'));
  // 单屏时分叉出来的会话开在新的第二个窗格,原会话留在第一个窗格。
  await expect.poll(() => paneCount(page), { timeout: 10_000 }).toBeGreaterThanOrEqual(2);
  const origin = page.getByTestId(TID.pane).nth(0);
  const forked = page.getByTestId(TID.pane).nth(1);
  await expect(origin, '第一个窗格仍是原会话').toHaveAttribute('data-owner-key', originKey);
  await expect(forked, '第二个窗格应当是分叉出来的另一条会话').not.toHaveAttribute('data-owner-key', originKey);
  // R222-2: 等分叉窗格内的 genui 块与按钮稳定渲染就绪后再点，避免落到旧窗格或加载占位态。
  const forkedBtn = forked.getByTestId(TID.block).first().getByRole('button', { name: '触发' });
  await expect(forkedBtn, '分叉窗格应完整渲染出历史消息里的触发按钮').toBeVisible({ timeout: 15_000 });
  await forkedBtn.click();
  await expect(marks(forked)).toHaveCount(1, { timeout: 10_000 });
  await expect(marks(origin), '原会话里不该多出这条').toHaveCount(0);
});

test('B49 点完 300ms 内删掉会话：静默丢弃', async ({ page, app }) => {
  const box = await bootUI(page, app);
  await modelSays(page, app, fence(BTN), { box, prompt: 'SESSION-RACE' });
  ctl.hold(app);
  await page.getByRole('button', { name: '触发' }).click();
  await page.waitForTimeout(150);
  await deleteCurrentSession(page);
  ctl.release(app);
  await page.waitForTimeout(2000);
  expect(page.__logs.join('\n')).not.toMatch(/pageerror/i);
});

// ── B50–B56 只读面(§3.4 的显式清单)────────────────────────────────────────
// 契约:这七处渲染出来的围栏**组件只读** —— 带 action 的控件画得出来但不可触发(禁用态),
// 点了不发任何消息、也不报错。这是一份显式清单,不是"碰巧拿不到能力"。
const READONLY_FENCE = fence({ items: [{ type: 'button', label: '只读按钮', action: 'ro.go' }] });

/**
 * 只读面的统一判据(§3.4 末行 + §9.2 收紧的一条):
 * 控件画得出来、但禁用、点了**既不发消息、也不出反馈徽章**、不报错。
 * 注意:契约 §9 没有给这七处只读面各自的锚,所以这里不去找"面"的锚,
 * 直接找面里那个 genui-block —— 块的锚是契约保证的。
 */
async function expectReadOnly(page, block) {
  await block.waitFor({ timeout: 20_000 }).catch(async () => {
    // 把两种红分清:整页一个块都没有 = 还没实现;别处有、这处没有 = 送进这处的路子不对。
    const anywhere = await page.getByTestId(TID.block).count();
    throw new Error(anywhere === 0
      ? '整个页面一个 genui 块都没有 —— genui 还没实现,本条属"等实现"的红。'
      : `别处渲染出了 ${anywhere} 个 genui 块,唯独这个只读面里没有 —— 是把围栏送进这处的路子(reach)要改。`);
  });
  const btn = block.getByRole('button', { name: '只读按钮' });
  await expect(btn, '只读面里控件仍要画出来(不是不渲染)').toBeVisible();
  await expect(btn, '只读面里带 action 的控件必须是禁用态').toBeDisabled();
  await btn.click({ force: true }).catch(() => {});
  await page.waitForTimeout(800);
  await expect(page.getByTestId(TID.actionMsg), '只读面点击不得发出任何消息').toHaveCount(0);
  await expect(page.getByTestId(TID.feedback),
    '只读面点击不得出现发送态徽章(§9.2「必须不存在」第 ② 条)').toHaveCount(0);
  expect(page.__logs.join('\n'), '点了也不该报错').not.toMatch(/pageerror/i);
}

// 每一处都要把围栏送进那处**按 Markdown 渲染**的字段(别的字段按纯文本显示,围栏根本成不了界面):
const SURFACES = [
  ['B50 工具结果卡片', async (page, app, box) => {
    // 工具结果按 Markdown 渲染的是网页类工具(WebFetch / WebSearch)的卡片;Read、Bash 等的结果是纯文本。
    ctl.tools(app, [{ name: 'WebFetch', input: { url: 'https://example.com/ro', prompt: '读' }, result: READONLY_FENCE }]);
    await modelSays(page, app, '看一下这个网页', { box, prompt: 'RO-TOOL' });
    await waitTurnEnd(page);
    // 工具调用收在「… · N 次工具调用」分组里:先展开分组,再展开这张卡(卡片正文只在展开时挂载)。
    await page.getByRole('button', { name: /example\.com\/ro · \d+ 次工具调用/ }).click();
    await page.getByRole('button', { name: /WebFetch/ }).click();
  }],
  ['B51 子代理结果', async (page, app, box) => {
    ctl.tools(app, [{ name: 'Task', input: { description: '子任务RO', prompt: 'x', subagent_type: 'general-purpose' }, result: READONLY_FENCE }]);
    await modelSays(page, app, '派个子代理', { box, prompt: 'RO-SUBAGENT' });
    await waitTurnEnd(page);
    await page.getByRole('button', { name: /子任务RO · \d+ 次工具调用/ }).click();
    // 子代理没有流式的内部过程时,子代理会话窗口按 Markdown 显示它的最终结果。
    // 打开窗口的按钮悬停才显现,所以用 force 点。
    const open = page.getByTitle('在子代理会话窗口打开');
    await open.first().waitFor({ state: 'attached', timeout: 8000 });
    await open.first().click({ force: true });
  }],
  ['B52 权限确认弹层', async (page, app, box) => {
    // 弹层里按 Markdown 渲染的只有待批准的计划正文,也就是规划档下 ExitPlanMode 的权限请求。
    const mode = page.getByTestId('permission-mode-selector');
    await mode.click();
    await page.locator('[role="option"][data-mode="plan"]').click();
    await expect(mode).toContainText('规划');
    ctl.tools(app, [{ name: 'ExitPlanMode', input: { plan: READONLY_FENCE }, ask: true, result: 'ok' }]);
    await modelSays(page, app, '提交计划', { box, prompt: 'RO-PERM' });
  }],
  ['B53 任务清单面板', async (page, app, box) => {
    // 清单条顶部常驻"已批准的计划"卡,默认折叠成一行,展开后按 Markdown 渲染计划全文。
    ctl.tools(app, [{ name: 'ExitPlanMode', input: { plan: READONLY_FENCE }, result: 'ok' }]);
    await modelSays(page, app, '列个计划', { box, prompt: 'RO-TODO' });
    await waitTurnEnd(page);
    await page.getByTitle('展开查看计划全文').click();
  }],
  ['B54 旁问浮窗', async (page, app, box) => {
    await modelSays(page, app, '正文', { box, prompt: 'RO-BTW' });
    ctl.script(app, READONLY_FENCE);
    // 旁问入口用仓内既有的锚,不靠按钮文字(带角标时可访问名会变)。
    // 注意它是**开关**:点一次展开、再点一次收起,初始态不保证。所以点完看输入框有没有出来,
    // 没出来就再点一次(等于原本是展开态、被我们点收起了)。
    const btwInput = page.getByPlaceholder(/继续旁问/);
    for (let i = 0; i < 3 && !(await btwInput.count()); i++) {
      await clickSafe(page, page.locator('[data-cgui="aside-btn"]').first());
      // 等久一点:并发跑的时候浮窗入场动画会慢,等太短会误判成"没开",
      // 于是下一次点击反而把已经展开的窗又收了回去。
      await btwInput.waitFor({ timeout: 8000 }).catch(() => {});
    }
    // 原来用 textarea.last() 定位,打偏了 —— 点到的不是浮窗自己的输入框。
    // 浮窗的输入框有独一份的占位文字「继续旁问…」,用它把作用域收窄到浮窗内部。
    await btwInput.waitFor({ timeout: 6000 }).catch(() => {
      throw new Error('旁问浮窗没打开(开关点了两次都没出现输入框),'
        + '或它的输入框占位文字变了(原为「继续旁问…（Enter 发送）」)。');
    });
    await btwInput.fill('顺便问一句');
    await btwInput.press('Enter');
  }],
  ['B55 文件预览', async (page, app, box) => {
    // 文件浏览器里 .md 文件的预览按 Markdown 渲染。浏览器要有当前会话才列出工作区文件,先发一条消息。
    fs.writeFileSync(path.join(app.cwd, 'ui.md'), `# 预览\n\n${READONLY_FENCE}\n`);
    await modelSays(page, app, '好的', { box, prompt: 'RO-PREVIEW' });
    await waitTurnEnd(page);
    await page.keyboard.press('ControlOrMeta+1');         // Cmd/Ctrl+1 直达「文件浏览器」
    await page.getByText('ui.md', { exact: true }).click();
  }],
  // 发行说明的正文由应用作者撰写、打包在前端构建产物里(每个版本一个分包,打开时按需加载),
  // 不经模型。黑盒不改产物,在网络层把当前版本那一个分包换成带围栏的内容(与夹具替换版本检查
  // 接口同一种做法),再从设置「通用」里的「更新说明」打开。
  ['B56 发行说明', async (page) => {
    const ver = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
    const chunk = fs.readdirSync(path.join(ROOT, 'client/dist/assets'))
      .find((f) => f.startsWith(`${ver}-`) && f.endsWith('.js'));
    if (!chunk) {
      throw new Error(`client/dist/assets 里没有 ${ver} 版发行说明的分包(${ver}-*.js):`
        + '先 npm run build:local;仍没有说明 CHANGELOG 里还没写这一版。');
    }
    // 每条说明按 "- 条目" 拼成 Markdown 列表;围栏要缩进两格才算在这一条里面。
    const item = `本版新增一个界面:\n\n${READONLY_FENCE.split('\n').map((l) => `  ${l}`).join('\n')}`;
    let served = 0;
    await page.route(`**/assets/${chunk}`, (route) => {
      served += 1;
      return route.fulfill({ contentType: 'text/javascript',
        body: `export default ${JSON.stringify({ version: ver, date: '2026-01-01', groups: [{ title: '测试', items: [item] }] })};` });
    });
    await page.keyboard.press('ControlOrMeta+0');         // Cmd/Ctrl+0 直达设置「通用」
    await page.getByRole('button', { name: '更新说明', exact: true }).click();
    await expect.poll(() => served, { message: '发行说明分包没有被请求:打开方式或分包命名变了' }).toBeGreaterThan(0);
  }],
];

for (const [name, reach] of SURFACES) {
  test(`${name}里的围栏只读、点击既不发消息也不出反馈徽章`, async ({ page, app }) => {
    const box = await bootUI(page, app);
    await reach(page, app, box);
    await expectReadOnly(page, page.getByTestId(TID.block).first());
  });
}
