// r246-error-interrupt-display 黑盒验收:只依据接口文件的行为清单(15 条)。只通过页面观测;假命令行见 helpers/fake-claude.mjs。
// 用例名前缀 Bnn = 行为清单第 nn 条(第 13 条拆成 a/b/c 三个入口)。「复现」类用例在现有代码上应因断言失败而不通过,「回归」类应通过。
import { test, expect } from '@playwright/test';
import {
  TXT, uniq, occurrences, norm, startSession, sendText, sendAndWait, clickStopAndWait, stopBtn, messageList, userCards, listText,
  clickSession, freshRowCount, reloadApp, openWorkspaceGroup, composerBox, pickMenu, MENU, waitDialog, linesOf, clickBtn, dialogCount, dialogLoc,
  buttonsNear, cardButtonLabels, fileRewindStub, checkpointsStub, openCheckpointList, openRowContaining, expectSeen, seenText,
  openSplit, activatePane, paneText, sendInPane, panes, sendSlash,
} from './helpers/runtime.mjs';

const KINDS = [
  { kind: 'err', directive: '[[err]]', needle: TXT.errNeedle },
  { kind: 'empty', directive: '[[empty]]', needle: TXT.emptyNote },
];
const CTRL = /回退|回滚|分叉|复制|重做|重新编辑/;
const segment = (text, needle) => { const i = text.indexOf(needle); return i < 0 ? null : text.slice(Math.max(0, i - 20), i + 160); };
const seedBack = async (page, ctx) => { await clickSession(page, 'seed', ctx); await expect(messageList(page).first(), '切到种子会话后应显示它的历史回复').toContainText('R246 历史回复', { timeout: 20_000 }); };

/** 会话 A:发一条以页面提示结束的消息,等提示出现且回合结束。 */
async function endedWithNotice(page, tagPrefix, kind) {
  const ctx = await startSession(page, tagPrefix);
  const m = uniq('R246N');
  await sendText(page, `${kind.directive} ${m}`);
  await expect(messageList(page).first(), `${kind.kind}:这一轮应以页面提示结束`).toContainText(kind.needle, { timeout: 30_000 });
  await expect(stopBtn(page)).toHaveCount(0, { timeout: 30_000 });
  return { ctx, m };
}

// ───────────────────────── 一、切会话后页面提示仍在 ─────────────────────────
test('B01 复现 页面提示结束的一轮_切到别的会话再切回_提示仍在原会话末尾且原文不变只出现一次', async ({ page }) => {
  for (const kind of KINDS) {
    const { ctx, m } = await endedWithNotice(page, 'b01', kind);
    const before = segment(await listText(page), kind.needle);
    expect(before, `${kind.kind}:切走前应读得到提示`).not.toBeNull();
    await seedBack(page, ctx);
    await clickSession(page, 'fresh', ctx);
    await expect(messageList(page).first(), `${kind.kind}:切回 A 后应显示 A 的提问`).toContainText(m, { timeout: 20_000 });
    await expect(messageList(page).first(), `${kind.kind}:切回 A 后 A 的末尾应仍有提示`).toContainText(kind.needle, { timeout: 10_000 });
    const text = await listText(page);
    expect(occurrences(text, kind.needle), `${kind.kind}:提示只出现一次`).toBe(1);
    expect(segment(text, kind.needle), `${kind.kind}:提示原文不变`).toBe(before);
    expect(text.indexOf(kind.needle), `${kind.kind}:提示在对话末尾(提问之后)`).toBeGreaterThan(text.indexOf(m));
  }
});

test('B02 复现 A留有报错块切走_在分屏另一窗格打开A发消息收到回复_第一窗格切回A_旧报错块不在新一轮之后', async ({ page }) => {
  const { ctx } = await endedWithNotice(page, 'b02', KINDS[0]);
  await seedBack(page, ctx); // 窗格 1 切到 B
  await openSplit(page, 2);
  await activatePane(page, 1);
  await clickSession(page, 'fresh', ctx); // 窗格 2 打开 A
  const m2 = uniq('R246N2');
  await sendInPane(page, 1, m2);
  await expect.poll(async () => occurrences(await paneText(page, 1), 'R246OK'), { message: '窗格 2 里的 A 应收到回复', timeout: 40_000 }).toBeGreaterThanOrEqual(1);
  await activatePane(page, 0);
  await clickSession(page, 'fresh', ctx); // 窗格 1 切回 A
  await expect.poll(async () => (await paneText(page, 0)).includes(m2), { message: '窗格 1 切回 A 后应显示新一轮的提问', timeout: 20_000 }).toBe(true);
  const t = await paneText(page, 0);
  const iErr = t.indexOf(TXT.errNeedle);
  expect(iErr === -1 || iErr < t.indexOf(m2), `旧报错块不应出现在新一轮之后(报错块位置 ${iErr},新一轮提问位置 ${t.indexOf(m2)})`).toBe(true);
});

test('B03 回归 A留有报错块_切到B或分屏另一窗格打开B_B的对话区没有A的报错块', async ({ page }) => {
  const { ctx } = await endedWithNotice(page, 'b03', KINDS[0]);
  await seedBack(page, ctx);
  expect(await listText(page), '单窗格切到 B:B 不应出现 A 的报错块').not.toContain(TXT.errNeedle);
  await clickSession(page, 'fresh', ctx);
  await openSplit(page, 2);
  await activatePane(page, 1);
  await clickSession(page, 'seed', ctx);
  await expect.poll(async () => (await paneText(page, 1)).includes('R246 历史回复'), { message: '分屏窗格 2 应打开 B', timeout: 20_000 }).toBe(true);
  expect(await paneText(page, 1), '分屏另一窗格打开 B:B 不应出现 A 的报错块').not.toContain(TXT.errNeedle);
});

test('B04 回归 切回A后发下一条消息_上一轮报错块消失_新一轮提问与回复正常_同一条提问只出现一次', async ({ page }) => {
  const { ctx, m } = await endedWithNotice(page, 'b04', KINDS[0]);
  await seedBack(page, ctx);
  await clickSession(page, 'fresh', ctx);
  await expect(messageList(page).first()).toContainText(m, { timeout: 20_000 });
  const m2 = uniq('R246N2');
  await sendAndWait(page, m2);
  await expect(messageList(page).first(), '新一轮应收到回复').toContainText('R246OK', { timeout: 20_000 });
  await expect(messageList(page).first(), '上一轮的报错块应已消失').not.toContainText(TXT.errNeedle, { timeout: 10_000 });
  const text = await listText(page);
  expect(occurrences(text, m2), '新一轮的提问只出现一次').toBe(1);
  expect(occurrences(text, m), '上一轮的提问只出现一次').toBe(1);
});

// ───────────────────────── 二、停止后的打断标记 ─────────────────────────
async function expectInterruptedView(page, m, what, { tool = false } = {}) {
  const list = messageList(page).first();
  await expect(list, `${what}:被停那一轮下方应显示打断提示行`).toContainText(TXT.interrupted, { timeout: 20_000 });
  const text = await listText(page);
  expect(occurrences(text, TXT.interrupted), `${what}:打断提示行恰好一行`).toBe(1);
  expect(text, `${what}:对话区不应出现打断原文`).not.toContain('[Request interrupted by user');
  expect(await userCards(page).filter({ hasText: /Request interrupted/ }).count(), `${what}:不应有内容为打断原文的用户气泡`).toBe(0);
  expect(await userCards(page).filter({ hasText: m }).count(), `${what}:被停那一轮的提问仍是用户气泡`).toBe(1);
  const labels = await buttonsNear(page, TXT.interrupted);
  expect(labels, `${what}:找得到提示行`).not.toBeNull();
  expect(labels.filter((l) => CTRL.test(l)), `${what}:打断提示行不应带回退/分叉/复制按钮`).toEqual([]);
}

test('B05 复现 回复输出文字时点停止_被停那一轮下方一行灰色打断提示_没有打断原文的用户气泡_无回退分叉按钮', async ({ page }) => {
  await startSession(page, 'b05');
  const m = uniq('R246H');
  await sendText(page, `[[hang]] ${m}`);
  await expect(messageList(page).first()).toContainText('R246PARTIAL', { timeout: 30_000 });
  await clickStopAndWait(page);
  await expectInterruptedView(page, m, '停止当时');
});

test('B06 复现 停止后切到别的会话再切回或刷新页面_打断提示的显示与停止当时相同', async ({ page }) => {
  const ctx = await startSession(page, 'b06');
  const m = uniq('R246H');
  await sendText(page, `[[hang]] ${m}`);
  await expect(messageList(page).first()).toContainText('R246PARTIAL', { timeout: 30_000 });
  await clickStopAndWait(page);
  await seedBack(page, ctx);
  await clickSession(page, 'fresh', ctx);
  await expect(messageList(page).first()).toContainText(m, { timeout: 20_000 });
  await expectInterruptedView(page, m, '切走再切回后');
  await reloadApp(page);
  await openWorkspaceGroup(page, ctx);
  await clickSession(page, 'fresh', ctx);
  await expect(messageList(page).first()).toContainText(m, { timeout: 20_000 });
  await expectInterruptedView(page, m, '刷新页面后');
});

test('B07 复现 工具正在执行时点停止_只显示打断提示一行_没有工具中断原文的用户气泡', async ({ page }) => {
  await startSession(page, 'b07');
  const m = uniq('R246T');
  await sendText(page, `[[tool]] ${m}`);
  await expect(messageList(page).first()).toContainText('R246PARTIAL', { timeout: 30_000 });
  await clickStopAndWait(page);
  await expectInterruptedView(page, m, '工具执行中停止');
  expect(await listText(page), '不应出现工具中断原文').not.toContain('Request interrupted by user for tool use');
});

test('B08 回归 停止后再发新消息正常回复_被停那轮提问仍有回退按钮_正文中间含打断字样的提问照常是带按钮的用户气泡', async ({ page }) => {
  await startSession(page, 'b08');
  const m1 = uniq('R246H');
  await sendText(page, `[[hang]] ${m1}`);
  await expect(messageList(page).first()).toContainText('R246PARTIAL', { timeout: 30_000 });
  await clickStopAndWait(page);
  const m2 = uniq('R246P');
  await sendAndWait(page, m2);
  await expect(messageList(page).first(), '停止后发的新消息应正常收到回复').toContainText('R246OK', { timeout: 20_000 });
  const stopped = userCards(page).filter({ hasText: m1 }).first();
  await stopped.hover();
  await expect(stopped.getByTitle('回滚 / 重新编辑'), '被停那一轮的提问应有回退入口').toBeVisible({ timeout: 8_000 });
  const plainLabels = await cardButtonLabels(userCards(page).filter({ hasText: m2 }).first());
  const m3 = uniq('R246MID');
  await sendAndWait(page, `${m3} 请解释 [Request interrupted by user] 这个字样`);
  const mid = userCards(page).filter({ hasText: m3 });
  await expect(mid, '正文中间含打断字样的提问应是用户气泡').toHaveCount(1);
  const midLabels = await cardButtonLabels(mid.first());
  expect(midLabels.some((l) => l.includes('回滚 / 重新编辑')), '该气泡应带回退入口').toBe(true);
  expect(midLabels, '该气泡的按钮应与普通提问气泡(同为最新一轮时)一致').toEqual(plainLabels);
});

// ───────────────────────── 三、/clear 的完成提示 ─────────────────────────
test('B09 复现 已有对话的会话里发/clear_对话区清空并显示完成提示_无provider空回复提示_无报错块', async ({ page }) => {
  await startSession(page, 'b09');
  const m1 = uniq('R246C');
  await sendAndWait(page, m1);
  await expect(messageList(page).first()).toContainText('R246OK', { timeout: 20_000 });
  await sendSlash(page, '/clear');
  await expect(messageList(page).first(), '应显示清空完成提示').toContainText(TXT.cleared, { timeout: 30_000 });
  await expect(stopBtn(page)).toHaveCount(0, { timeout: 30_000 });
  const text = await listText(page);
  expect(text, '之前的提问应已从对话区消失').not.toContain(m1);
  expect(text, '之前的回复应已从对话区消失').not.toContain('R246OK');
  expect(text, '不应出现 provider 空回复提示').not.toContain('provider 没有返回任何内容');
  expect(text, '不应出现报错块').not.toContain('❌');
});

test('B10 复现 /clear之后同一窗格发新消息_正常回复_只有这一轮_看不到清空前的对话_完成提示随新一轮消失', async ({ page }) => {
  await startSession(page, 'b10');
  const m1 = uniq('R246C');
  await sendAndWait(page, m1);
  await sendSlash(page, '/clear');
  await expect(messageList(page).first()).toContainText(TXT.cleared, { timeout: 30_000 });
  await expect(stopBtn(page)).toHaveCount(0, { timeout: 30_000 });
  const m2 = uniq('R246D');
  await sendAndWait(page, m2);
  await expect(messageList(page).first(), '新一轮应收到回复').toContainText('R246OK', { timeout: 20_000 });
  await expect(messageList(page).first(), '完成提示应随新一轮消失').not.toContainText(TXT.cleared, { timeout: 10_000 });
  const text = await listText(page);
  expect(text, '看不到清空前的提问').not.toContain(m1);
  expect(occurrences(text, 'R246OK'), '对话区只有这一轮的回复').toBe(1);
  expect(await userCards(page).count(), '对话区只有一个用户气泡').toBe(1);
  expect(occurrences(text, m2), '新提问只出现一次').toBe(1);
});

test('B11 回归 已有对话的会话里发/compact_显示压缩完成提示_之前的对话仍在', async ({ page }) => {
  await startSession(page, 'b11');
  const m1 = uniq('R246K');
  await sendAndWait(page, m1);
  await sendSlash(page, '/compact');
  await expect(messageList(page).first(), '应显示压缩完成提示').toContainText(TXT.compacted, { timeout: 30_000 });
  await expect(messageList(page).first(), '之前的对话仍在').toContainText(m1);
});

// ───────────────────────── 四、回退到第一条提问的说明 ─────────────────────────
async function twoTurnSession(page, name, { files = ['note.txt'], turns = 2 } = {}) {
  const ctx = await startSession(page, name, { seen: true });
  await fileRewindStub(page, { files });
  await checkpointsStub(page, ctx);
  const ms = [];
  for (let i = 0; i < turns; i += 1) { const m = uniq(`R246RB${i}`); ms.push(m); await sendAndWait(page, `${m} 第${i + 1}条提问`); }
  await expect(messageList(page).first()).toContainText('R246OK', { timeout: 20_000 });
  return { ctx, ms };
}
async function confirmIfDialog(page) {
  await page.waitForTimeout(1500);
  if (await dialogCount(page)) await dialogLoc(page).getByRole('button').filter({ hasNotText: /取消/ }).last().click({ timeout: 8_000 });
}
async function originalStillThere(page, ctx, laterMarker, firstMarker, what) {
  const txt = await openRowContaining(page, ctx, laterMarker);
  expect(txt, `${what}:侧栏里应仍有原会话,点开后内容与回退前相同(含第二条提问)`).not.toBeNull();
  expect(txt, `${what}:原会话里第一条提问仍在`).toContain(firstMarker);
}

test('B12 复现 回退第一条提问的消息和文件_确认框多一行说明_确认后出现已新建会话并发送这条消息的提示_原会话仍在侧栏', async ({ page }) => {
  const { ctx, ms } = await twoTurnSession(page, 'b12');
  await pickMenu(page, ms[0], MENU.both);
  const d = await waitDialog(page, '回退消息和文件');
  expect(await linesOf(d), '确认框应有第一条提问的说明行').toContain(TXT.firstLine);
  await clickBtn(d, '回退');
  await expectSeen(page, TXT.doneResend, '回退并重发完成提示');
  await originalStillThere(page, ctx, ms[1], ms[0], '回退消息和文件');
});

test('B13a 复现 对第一条提问点仅回退消息_不弹确认框_完成后出现已新建会话并发送这条消息的提示', async ({ page }) => {
  const { ctx, ms } = await twoTurnSession(page, 'b13a');
  await pickMenu(page, ms[0], MENU.msgOnly);
  await page.waitForTimeout(800);
  expect(await dialogCount(page), '仅回退消息不弹确认框').toBe(0);
  await expectSeen(page, TXT.doneResend, '回退并重发完成提示');
  await originalStillThere(page, ctx, ms[1], ms[0], '仅回退消息');
});

test('B13b 复现 只有一轮的会话点重做此轮_完成后出现已新建会话并发送这条消息的提示', async ({ page }) => {
  const { ms } = await twoTurnSession(page, 'b13b', { turns: 1 });
  await userCards(page).last().hover();
  const redo = page.getByTitle(/重做此轮/).or(page.getByRole('button', { name: /重做/ })).first();
  await redo.click({ timeout: 8_000, force: true });
  await confirmIfDialog(page);
  await expectSeen(page, TXT.doneResend, '重做完成提示');
  expect(ms.length).toBe(1);
});

test('B13c 复现 编辑第一条提问后发送_完成后出现已新建会话并发送这条消息的提示', async ({ page }) => {
  const { ms } = await twoTurnSession(page, 'b13c', { turns: 2 });
  await pickMenu(page, ms[0], MENU.edit);
  const box = composerBox(page).last();
  await expect(box, '原文应回到输入框').toHaveValue(new RegExp(ms[0]), { timeout: 20_000 });
  await box.fill(`${ms[0]} 改过的第一条`);
  await box.press('Enter');
  await confirmIfDialog(page);
  await expectSeen(page, TXT.doneResend, '编辑后发送的完成提示');
});

test('B14 复现 检查点下拉选第一个检查点_确认框多一行说明_确认后出现已回到检查点提示', async ({ page }) => {
  const { ctx, ms } = await twoTurnSession(page, 'b14');
  await openCheckpointList(page);
  await page.locator('button').filter({ hasText: ms[0] }).first().click();
  const d = await waitDialog(page, '回到检查点');
  expect(await linesOf(d), '确认框应有第一条提问的说明行').toContain(TXT.firstLine);
  await clickBtn(d, '回到这里');
  await expectSeen(page, TXT.doneCheckpoint, '回到检查点完成提示');
  // 主会话 2026-12-16 补:回到检查点的结果框(与第二个检查点相同的那种)要先点掉,才能操作侧栏;完成提示已在上一句核对过。
  await confirmIfDialog(page);
  await expect(dialogLoc(page), '结果框点掉后应关闭').toBeHidden({ timeout: 20_000 });
  await originalStillThere(page, ctx, ms[1], ms[0], '回到检查点');
});

test('B15 回归 对第二条提问回退消息和文件或选第二个检查点_确认框与完成提示都没有新建会话的说明_仍在原会话_侧栏不多会话', async ({ page }) => {
  const { ctx, ms } = await twoTurnSession(page, 'b15');
  const rowsBefore = await freshRowCount(page, ctx);
  await pickMenu(page, ms[1], MENU.both);
  let d = await waitDialog(page, '第二条回退消息和文件');
  expect((await linesOf(d)).join('\n'), '确认框不应有新建会话的说明').not.toContain('原会话保留在侧栏');
  await clickBtn(d, '回退');
  await expect(dialogLoc(page)).toBeHidden({ timeout: 20_000 });
  await expect(stopBtn(page)).toHaveCount(0, { timeout: 40_000 });
  await openCheckpointList(page);
  await page.locator('button').filter({ hasText: ms[1] }).first().click();
  d = await waitDialog(page, '第二个检查点');
  expect((await linesOf(d)).join('\n'), '检查点确认框不应有新建会话的说明').not.toContain('原会话保留在侧栏');
  await clickBtn(d, '回到这里');
  await expect(dialogLoc(page)).toBeHidden({ timeout: 20_000 });
  await page.waitForTimeout(2500);
  const seen = await seenText(page);
  expect(seen, '完成提示里不应有新建会话的说明').not.toContain('原会话保留在侧栏');
  expect(norm(await listText(page)), '仍在原会话:第一条提问仍在').toContain(ms[0]);
  expect(await freshRowCount(page, ctx), '侧栏不多出会话').toBe(rowsBefore);
});
