// r228 消息菜单四个入口(只还原文件 / 回退消息和文件 / 编辑后重发)与老回合、无文件回合、回合在跑、工作区外文件。
// 依据只有 BRIEF 与 INTERFACE(3.1 页面入口)。文案按 INTERFACE 原文(全角标点)。
// 标准场景见 helpers/kit.mjs 的 twoTurns:T1 改 a.txt、新建 n1.txt、Bash 新建 bashnew.txt、Bash 追加 c.txt;T2 新建 w2.txt、改 d.txt。
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import {
  mk, turn, twoTurns, pickMenu, MENU, waitDialog, clickBtn, linesOf, dialog, expectSeen, cardCount, trackRequests, hasChatPost, clearScript, composer,
  disk, ALL, FOUR, AFTER_TWO, RESTORED, TXT, rEdit, write, bash, stopBtn, uniq, wsRoot, sleep, startTurn, records,
  SUB_FILES, SUB_NAMES, SUB_AFTER, SUB_ORIG, subSteps, cwdsOf, mkOffline, openOffline, runCliTurn,
} from './helpers/kit.mjs';
import { homeDir, claudeDir } from './helpers/kit.mjs';
import { pretrustWorkspace } from '../pretrust.mjs';

const rewindReqs = (reqs, dry) => reqs.filter((r) => r.method === 'POST' && /\/rewind-files$/.test(r.path) && r.body.includes(`"dryRun":${dry}`));
const listed = (lines) => lines.filter((l) => l.startsWith('· ')).map((l) => l.slice(2));

test('R01 只还原文件_确认框清单与实际还原一致_Bash改的不动_新建的删除_对话不变', async ({ page }) => {
  const { w, t1, t2 } = await twoTurns(page, 'r01');
  expect(disk(w, ALL), '前置:两轮之后磁盘应是改完的状态').toEqual(AFTER_TWO);
  const reqs = trackRequests(page);
  await pickMenu(page, t1.mark, MENU.filesOnly);
  const d = await waitDialog(page, '只还原文件');
  const lines = await linesOf(d);
  expect(lines[0], '标题行').toBe('只还原文件？对话保持原样。');
  expect(lines, '清单标题').toContain('会被还原的文件（4 个）：');
  expect(listed(lines).sort(), '清单只列写文件、改文件工具改过的四个(相对路径),不含 Bash 动过的 bashnew.txt、c.txt').toEqual(FOUR);
  expect(lines, '恒有的提示行').toContain(TXT.noteBash);
  expect(lines.some((l) => l.includes('以下文件在工作区外')), '没有工作区外文件时不应出现这一段').toBe(false);
  await expect(d.getByRole('button', { name: '还原', exact: true })).toBeVisible();
  await expect(d.getByRole('button', { name: '取消', exact: true })).toBeVisible();
  expect(disk(w, ALL), '确认框打开期间(预演)不得改动任何文件').toEqual(AFTER_TWO);
  await clickBtn(d, '还原');
  await expectSeen(page, '已把 4 个文件还原到这条消息发送前的状态。', '只还原文件成功提示');
  expect(disk(w, ALL), '清单里的四个文件还原(新建的删除),Bash 动的两个保持原样').toEqual(RESTORED);
  expect(await cardCount(page, t1.mark), '对话保持原样:T1 还在').toBe(1);
  expect(await cardCount(page, t2.mark), '对话保持原样:T2 还在').toBe(1);
  expect(hasChatPost(reqs).length, '只还原文件不重发,不应有新的 /api/chat 请求').toBe(0);
});

test('R02 回退消息和文件_确认后文件还原_对话裁到这条并重发', async ({ page }) => {
  const { w, t1, t2 } = await twoTurns(page, 'r02');
  clearScript(t1.mark); // 重发时模型只回文字,不再动文件,磁盘状态才能说明"还原"
  const reqs = trackRequests(page);
  await pickMenu(page, t1.mark, MENU.both);
  const d = await waitDialog(page, '回退消息和文件');
  const lines = await linesOf(d);
  expect(lines[0], '标题行').toBe('回退消息和文件？');
  expect(listed(lines).sort(), '清单').toEqual(FOUR);
  expect(lines, '恒有的提示行').toContain(TXT.noteBash);
  await expect(d.getByRole('button', { name: '回退', exact: true })).toBeVisible();
  await clickBtn(d, '回退');
  await expect.poll(() => disk(w, ALL), { message: '文件应还原到 T1 之前(Bash 动的两个不动)', timeout: 30_000 }).toEqual(RESTORED);
  await expect.poll(() => cardCount(page, t2.mark), { message: 'T2 应被裁掉', timeout: 30_000 }).toBe(0);
  await expectSeen(page, '工作区文件已还原到这条消息发送前的状态。', '结束提示');
  expect(await cardCount(page, t1.mark), 'T1 被再次发送,界面上只有一条').toBe(1);
  expect(hasChatPost(reqs).length, '回退消息和文件会再次发送本条').toBeGreaterThanOrEqual(1);
});

test('R03 编辑后重发_点菜单只回填_点发送才弹框_此前文件与对话都没动', async ({ page }) => {
  const { w, t1, t2 } = await twoTurns(page, 'r03');
  const reqs = trackRequests(page);
  await pickMenu(page, t1.mark, MENU.edit);
  await expect(composer(page), '原文应回到输入框').toHaveValue(t1.text, { timeout: 20_000 });
  await page.waitForTimeout(1500);
  expect(await dialog(page).count(), '点菜单时不弹确认框(确认在点发送时)').toBe(0);
  expect(rewindReqs(reqs, true).length + rewindReqs(reqs, false).length, '点菜单时不应请求预演或还原').toBe(0);
  expect(disk(w, ALL), '点菜单时文件不动').toEqual(AFTER_TWO);
  await composer(page).fill('改后的内容 R228EDIT');
  await composer(page).press('Enter');
  const d = await waitDialog(page, '编辑后重发');
  const lines = await linesOf(d);
  expect(lines[0], '标题行').toBe('还原文件并回退到这条消息之前，再发送编辑后的内容？');
  expect(listed(lines).sort(), '清单').toEqual(FOUR);
  await expect(d.getByRole('button', { name: '还原并发送', exact: true })).toBeVisible();
  await expect(d.getByRole('button', { name: '取消', exact: true })).toBeVisible();
  expect(hasChatPost(reqs).length, '确认之前不得发送').toBe(0);
  expect(disk(w, ALL), '确认之前文件不动').toEqual(AFTER_TWO);
  expect(await cardCount(page, t2.mark), '确认之前对话不动').toBe(1);
});

test('R04 编辑后重发_点取消_不回退不发送_输入框保留编辑后的内容', async ({ page }) => {
  const { w, t1, t2 } = await twoTurns(page, 'r04');
  const EDITED = '改后的内容 R228CANCEL';
  const reqs = trackRequests(page);
  await pickMenu(page, t1.mark, MENU.edit);
  await expect(composer(page)).toHaveValue(t1.text, { timeout: 20_000 });
  await composer(page).fill(EDITED);
  await composer(page).press('Enter');
  const d = await waitDialog(page, '编辑后重发');
  await clickBtn(d, '取消');
  await expect(dialog(page), '取消后框关闭').toHaveCount(0, { timeout: 10_000 });
  await expect(composer(page), '输入框恢复成编辑后的内容').toHaveValue(EDITED);
  await page.waitForTimeout(1500);
  expect(disk(w, ALL), '取消后文件一个字节没动').toEqual(AFTER_TWO);
  expect(hasChatPost(reqs).length, '取消后没有发送').toBe(0);
  expect(rewindReqs(reqs, false).length, '取消后没有请求真还原').toBe(0);
  expect(await cardCount(page, t2.mark), '取消后对话没回退(T2 还在)').toBe(1);
  expect(await cardCount(page, t1.mark), '取消后对话没回退(T1 还在)').toBe(1);
});

test('R05 编辑后重发_确认后文件还原_改后的文字发出_原来这条之后的对话被裁掉', async ({ page }) => {
  const { w, t1, t2 } = await twoTurns(page, 'r05');
  const EDITED = '改后的内容 R228CONFIRM';
  const reqs = trackRequests(page);
  await pickMenu(page, t1.mark, MENU.edit);
  await expect(composer(page)).toHaveValue(t1.text, { timeout: 20_000 });
  await composer(page).fill(EDITED);
  await composer(page).press('Enter');
  const d = await waitDialog(page, '编辑后重发');
  await clickBtn(d, '还原并发送');
  await expect.poll(() => disk(w, ALL), { message: '文件应还原到 T1 之前', timeout: 30_000 }).toEqual(RESTORED);
  await expect.poll(() => cardCount(page, EDITED), { message: '改后的文字应作为新提问出现', timeout: 30_000 }).toBe(1);
  expect(await cardCount(page, t1.mark), '被改写的原 T1 不再显示').toBe(0);
  expect(await cardCount(page, t2.mark), 'T2 被裁掉').toBe(0);
  expect(hasChatPost(reqs).filter((r) => r.body.includes('R228CONFIRM')).length, '改后的文字只发送一次').toBe(1);
});

test('R06 检查点下拉_每个回退点一条_最新在前_老回合不列_没有新快照与删除按钮_底部有说明', async ({ page }) => {
  const { w, t1, t2 } = await twoTurns(page, 'r06');
  await page.getByTitle(/更多会话操作/).first().click();
  await page.getByRole('button', { name: /^检查点$/ }).first().click();
  await expect(page.getByText(TXT.cpFooter), '列表下方说明行').toBeVisible({ timeout: 15_000 });
  const rows = page.locator('button').filter({ hasText: '请按约定调用工具' });
  await expect(rows, '只有 T1、T2 两条(老回合没有备份,不列)').toHaveCount(2);
  await expect(rows.first(), '最新在前').toContainText(t2.mark);
  await expect(rows.last()).toContainText(t1.mark);
  expect(await page.getByRole('button', { name: /新快照|快照中/ }).count(), '不再有「新快照」按钮').toBe(0);
  expect(await page.getByTitle(/删除.*回滚点/).count(), '不再有每条的删除按钮与「删除本会话的全部回滚点」').toBe(0);
  expect(await page.getByText(/before:/).count(), '不显示 before: 快照名').toBe(0);
});

test('R07 回到检查点_确认后文件还原且对话回到这条消息之前', async ({ page }) => {
  const { w, t1, t2 } = await twoTurns(page, 'r07');
  await page.getByTitle(/更多会话操作/).first().click();
  await page.getByRole('button', { name: /^检查点$/ }).first().click();
  await page.locator('button').filter({ hasText: t1.mark }).first().click();
  const d = await waitDialog(page, '回到检查点');
  const lines = await linesOf(d);
  expect(lines[0], '标题行').toBe('回到这条消息发送前？');
  expect(lines[1], '第二行是这条提问的前 60 个字').toBe(t1.text.slice(0, 60));
  expect(listed(lines).sort(), '清单').toEqual(FOUR);
  expect(lines, '检查点专有行').toContain('会话消息回退到这条消息之前。');
  expect(lines, '恒有的提示行').toContain(TXT.noteBash);
  await expect(d.getByRole('button', { name: '回到这里', exact: true })).toBeVisible();
  await clickBtn(d, '回到这里');
  await expect.poll(() => disk(w, ALL), { message: '文件应还原到 T1 之前', timeout: 30_000 }).toEqual(RESTORED);
  // cardCount 返回 Promise:两个结果必须各自 await 之后再相加(直接相加得到字符串,永远不等于 0)
  await expect.poll(async () => { const c2 = await cardCount(page, t2.mark); const c1 = await cardCount(page, t1.mark); return c2 + c1; }, { message: 'T1、T2 都应不再显示(对话回到 T1 之前)', timeout: 30_000 }).toBe(0);
  expect(await cardCount(page, w.title), '更早的老回合还在').toBe(1);
});

test('R08 回合在跑时只还原文件_确认框提示先停回合_确认后回合停下且文件还原', async ({ page }) => {
  const w = await mk(page, 'r08', { files: { 'a.txt': 'orig-a\n' } });
  const t1 = await turn(page, w, rEdit(w.abs('a.txt'), 'orig-a', 'new-a'));
  const t2 = await turn(page, w, [write(w.abs('w2.txt'), 'two\n'), bash('sleep 45')], { wait: false });
  await expect.poll(() => fs.existsSync(w.abs('w2.txt')), { message: 'T2 应已写出 w2.txt', timeout: 60_000 }).toBe(true);
  await expect(stopBtn(page), '此时回合应还在跑').toHaveCount(1);
  await pickMenu(page, t1.mark, MENU.filesOnly);
  const d = await waitDialog(page, '回合在跑时的只还原文件');
  const lines = await linesOf(d);
  expect(lines, '回合在跑的提示行').toContain(TXT.running);
  expect(listed(lines).sort(), '清单').toEqual(['a.txt', 'w2.txt']);
  await clickBtn(d, '还原');
  await expect(stopBtn(page), '确认后应先停回合').toHaveCount(0, { timeout: 40_000 });
  await expectSeen(page, '已把 2 个文件还原到这条消息发送前的状态。', '成功提示');
  expect(disk(w, ['a.txt', 'w2.txt']), '文件还原').toEqual({ 'a.txt': 'orig-a\n', 'w2.txt': null });
  expect(await cardCount(page, t2.mark), '对话保持原样').toBe(1);
});

// 前置状态的造法:seedSession 落盘的第一条提问(u0)是命令行从未开启过原生快照时写下的,会话续接后它之后才有备份。
// 这个前置在 R09/R10 里靠页面行为证明(弹出「这一轮没有文件备份」的提示而不是文件清单),接口层的直接证明见 b-api 的 R14。
test('R09 老回合_回退消息和文件_提示没有备份只能回退对话_确认后只回退对话_文件不动', async ({ page }) => {
  const w = await mk(page, 'r09', { files: { 'a.txt': 'orig-a\n' } });
  const t1 = await turn(page, w, rEdit(w.abs('a.txt'), 'orig-a', 'new-a'));
  const reqs = trackRequests(page);
  await pickMenu(page, w.title, MENU.both);
  const d = await waitDialog(page, '老回合回退消息和文件');
  const text = await d.innerText();
  expect(text, '原因句 + 只能回退对话').toContain(`${TXT.missingReason}，只能回退对话，工作区文件不会改动。`);
  expect(text, '不应出现文件清单').not.toContain('会被还原的文件');
  await expect(d.getByRole('button', { name: '只回退对话', exact: true })).toBeVisible();
  await expect(d.getByRole('button', { name: '取消', exact: true })).toBeVisible();
  await clickBtn(d, '只回退对话');
  await expectSeen(page, '工作区文件未改动。', '结束提示');
  await expect.poll(() => cardCount(page, t1.mark), { message: '对话已回退:T1 不再显示', timeout: 30_000 }).toBe(0);
  expect(disk(w, ['a.txt']), '老回合回退不得动 T1 改过的文件').toEqual({ 'a.txt': 'new-a\n' });
  expect(rewindReqs(reqs, false).length, '没有备份时不应发起真还原').toBe(0);
});

test('R10 老回合_只还原文件_提示无法还原_不做任何改动', async ({ page }) => {
  const w = await mk(page, 'r10', { files: { 'a.txt': 'orig-a\n' } });
  const t1 = await turn(page, w, rEdit(w.abs('a.txt'), 'orig-a', 'new-a'));
  const reqs = trackRequests(page);
  await pickMenu(page, w.title, MENU.filesOnly);
  await expectSeen(page, `${TXT.missingReason}，无法还原文件。`, '老回合只还原文件的提示');
  await page.waitForTimeout(1000);
  expect(disk(w, ['a.txt']), '文件不动').toEqual({ 'a.txt': 'new-a\n' });
  expect(await cardCount(page, t1.mark), '对话不动').toBe(1);
  expect(rewindReqs(reqs, false).length, '不发起真还原').toBe(0);
  expect(hasChatPost(reqs).length, '不重发').toBe(0);
});

test('R11 这条消息之后没有要还原的文件_只还原文件仍弹框说明_确认后提示工作区未改动', async ({ page }) => {
  const w = await mk(page, 'r11', { files: { 'a.txt': 'orig-a\n' } });
  await turn(page, w, rEdit(w.abs('a.txt'), 'orig-a', 'new-a'));
  const t2 = await turn(page, w, []); // 只有文字的一轮
  const reqs = trackRequests(page);
  await pickMenu(page, t2.mark, MENU.filesOnly);
  const d = await waitDialog(page, '无文件可还原');
  const lines = await linesOf(d);
  expect(lines, '无文件的说明行').toContain(TXT.noFiles);
  expect(lines, '恒有的提示行').toContain(TXT.noteBash);
  expect(lines.some((l) => l.startsWith('会被还原的文件')), '不应有清单标题').toBe(false);
  await clickBtn(d, '还原');
  await expectSeen(page, '没有需要还原的文件，工作区未改动。', '清单为空的提示');
  expect(disk(w, ['a.txt']), 'T1 改的文件不受影响(它在 T2 之前)').toEqual({ 'a.txt': 'new-a\n' });
});

test('R12 清单里有工作区外的文件_确认框单独列出绝对路径_确认后照常还原', async ({ page }) => {
  const outDir = path.join(wsRoot(), uniq('outside'));
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(fs.realpathSync(outDir), 'out.txt');
  fs.writeFileSync(outFile, 'orig-out\n');
  const w = await mk(page, 'r12', { files: { 'a.txt': 'orig-a\n' } });
  const t1 = await turn(page, w, [...rEdit(w.abs('a.txt'), 'orig-a', 'new-a'), ...rEdit(outFile, 'orig-out', 'new-out')]);
  expect(fs.readFileSync(outFile, 'utf8'), '前置:模型改了工作区外的文件').toBe('new-out\n');
  await pickMenu(page, t1.mark, MENU.filesOnly);
  const d = await waitDialog(page, '含工作区外文件');
  const lines = await linesOf(d);
  expect(lines, '工作区内的写相对路径').toContain('· a.txt');
  const at = lines.indexOf('以下文件在工作区外：');
  expect(at, '应有「以下文件在工作区外：」一段').toBeGreaterThan(0);
  expect(lines.slice(at + 1), '工作区外的写绝对路径').toContain(`· ${outFile}`);
  await clickBtn(d, '还原');
  await expect.poll(() => fs.readFileSync(outFile, 'utf8'), { message: '工作区外的文件也照常还原', timeout: 30_000 }).toBe('orig-out\n');
  expect(fs.readFileSync(w.abs('a.txt'), 'utf8'), '工作区内的文件还原').toBe('orig-a\n');
});

// R30(测试锁定后补定,INTERFACE 3.1.3 预演回 404 MESSAGE_NOT_FOUND 一条):刚发出、还没写进会话记录的消息,在命令行的备份里没有单独的一份。
// 造法:拦住这条消息的 POST /api/chat 不放行(消息气泡已画出,会话记录里还没有它),然后对它点「回退消息和文件」。
const NO_OWN_BACKUP = '这条消息没有单独的文件备份（回合进行中并入，或还没写进会话记录）';
test('R30 刚发出还没写进会话记录的消息_回退消息和文件_弹框说明没有单独备份只能回退对话_确认后不还原文件', async ({ page }) => {
  const w = await mk(page, 'r30', { files: { 'a.txt': 'orig-a\n' } });
  await turn(page, w, rEdit(w.abs('a.txt'), 'orig-a', 'new-a'));
  expect(disk(w, ['a.txt']), '前置:上一轮已改 a.txt').toEqual({ 'a.txt': 'new-a\n' });
  let release; const gate = new Promise((r) => { release = r; });
  let held = 0;
  let heldDone = false;
  await page.route(/\/api\/chat$/, async (route) => {
    if (route.request().method() === 'POST') {
      held += 1;
      if (held === 1) { await gate; try { await route.continue(); } catch { /* 页面已关 */ } heldDone = true; return; }
    }
    await route.continue();
  });
  const dryStatus = [];
  page.on('response', (res) => {
    try {
      const u = new URL(res.url());
      if (res.request().method() === 'POST' && /\/rewind-files$/.test(u.pathname) && (res.request().postData() || '').includes('"dryRun":true')) dryStatus.push(res.status());
    } catch { /* */ }
  });
  try {
    const mark = await startTurn(page, []); // 这条只回文字;被拦住时模型根本收不到
    await expect.poll(() => held, { message: '前置:这条消息的 POST /api/chat 应被拦住(第一次)', timeout: 15_000 }).toBe(1);
    expect(records(w).some((r) => r.type === 'user' && JSON.stringify(r.message && r.message.content).includes(mark)), '前置:这条消息还没写进会话记录').toBe(false);
    const reqs = trackRequests(page);
    await pickMenu(page, mark, MENU.both);
    const d = await waitDialog(page, '刚发出还没写进记录的消息回退消息和文件');
    const text = await d.innerText();
    expect(text, '原因句 + 只能回退对话').toContain(`${NO_OWN_BACKUP}，只能回退对话，工作区文件不会改动。`);
    expect(text, '不应出现文件清单').not.toContain('会被还原的文件');
    await expect(d.getByRole('button', { name: '只回退对话', exact: true })).toBeVisible();
    await expect(d.getByRole('button', { name: '取消', exact: true })).toBeVisible();
    expect(dryStatus, '前置:这条消息的预演应回 404(会话记录里没有它的提问行)').toContain(404);
    await clickBtn(d, '只回退对话');
    await expectSeen(page, '工作区文件未改动。', '结束提示');
    await page.waitForTimeout(1500);
    expect(rewindReqs(reqs, false).length, '没有单独备份时不应发起真还原').toBe(0);
    expect(disk(w, ['a.txt']), '工作区文件逐字不变').toEqual({ 'a.txt': 'new-a\n' });
  } finally {
    release(); // 放行被拦的请求,不留悬挂
    if (held >= 1) await expect.poll(() => heldDone, { timeout: 20_000 }).toBe(true).catch(() => {});
  }
});

// R33(会话中途换目录,INTERFACE 第 3 节开头与 3.1.2):会话是在终端里跑出来的(后端没有它的命令行进程),模型中途 `cd sub`;
// 页面里打开后点「回退消息和文件」,清单里的路径以启动目录为基准:a.txt、sub/a.txt、new.txt,而不是 sub/sub/… 或绝对路径。
test('R33 会话中途换目录_没有命令行进程的会话_回退消息和文件_清单是启动目录为基准的三个相对路径_确认后三个文件都回到这一轮之前', async ({ page }) => {
  const w = mkOffline('r33', SUB_FILES);
  // r249c:会话中途换到的子目录(不在 git 里,自成一个信任范围)也登记为已信任;回退时命令行按会话最后的工作目录启动。命令行配置目录钉在 HOME/.claude,两处都写
  pretrustWorkspace(homeDir(), path.join(w.cwd, 'sub')); pretrustWorkspace(claudeDir(), path.join(w.cwd, 'sub'));
  const t1 = await runCliTurn(w, subSteps(w));
  expect(disk(w, SUB_NAMES), '前置:这一轮改完之后的磁盘').toEqual(SUB_AFTER);
  expect(cwdsOf(w), '前置:换目录之后记录里的 cwd 是子目录').toContain(path.join(w.cwd, 'sub'));
  clearScript(t1.mark); // 回退后的自动重发,模型只回文字、不再动文件,磁盘状态才能说明"还原"
  await openOffline(page, w);
  const reqs = trackRequests(page);
  await pickMenu(page, t1.mark, MENU.both);
  const d = await waitDialog(page, '换过目录的会话回退消息和文件');
  const lines = await linesOf(d);
  expect(lines[0], '标题行').toBe('回退消息和文件？');
  expect(lines, '清单标题:3 个').toContain('会被还原的文件（3 个）：');
  expect(listed(lines).sort(), '清单 = 启动目录为基准的三个相对路径').toEqual(['a.txt', 'new.txt', 'sub/a.txt']);
  expect(lines.some((l) => l.includes('sub/sub')), '不应出现 sub/sub 之类的错路径').toBe(false);
  expect(lines.some((l) => l.includes('以下文件在工作区外')), '三个文件都在会话工作目录内,不应出现「工作区外」一段').toBe(false);
  expect(lines, '恒有的提示行').toContain(TXT.noteBash);
  expect(disk(w, SUB_NAMES), '确认框打开期间不得改动文件').toEqual(SUB_AFTER);
  await clickBtn(d, '回退');
  await expect.poll(() => disk(w, SUB_NAMES), { message: '三个文件回到这一轮之前(new.txt 被删)', timeout: 30_000 }).toEqual(SUB_ORIG);
  await expectSeen(page, '工作区文件已还原到这条消息发送前的状态。', '结束提示');
  await expect.poll(() => cardCount(page, t1.mark), { message: '这条提问被再次发送,界面上只有一条', timeout: 30_000 }).toBe(1);
  expect(hasChatPost(reqs).length, '回退消息和文件会再次发送本条').toBeGreaterThanOrEqual(1);
});
