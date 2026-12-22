// r223 页面验收:回合进行中排队 → 排队栏 → 合成一轮 / 撤回 / 并入 / 停止 / 切会话 / 切模型 / 重开应用 / 迁移 / 命令行仍在干活。只依据 BRIEF 与 INTERFACE 3.7–3.10。
// 观测:页面(data-testid / data-cgui / title / 文案)、假命令行日志、会话记录文件。每个用例全新工作区与会话。
import fs from 'node:fs';
import { test, expect } from '@playwright/test';
import { seedSession, uniqueTag, writeScenario, recordsOf, stdinLog, launchLog, turnLog, controlLog, sleepMs, rid, ageFile, plantRegistration, stopAllHolders, restartBackend } from './helpers/fixtures.mjs';
import * as ui from './helpers/runtime.mjs';
import { promptRows, rowText, lastPrompts, cancelsOf, startTurn } from './helpers/common.mjs';

const FAST = { chunkCount: 3, chunkIntervalMs: 100 };
const items = (page) => page.locator('[data-testid="queue-item"]');
const itemOf = (page, text) => items(page).filter({ hasText: text });
const box = (page) => ui.composerBox(page).last();
const texts = (ctx) => promptRows(ctx).map(rowText);
const stdinTexts = (ctx, t) => stdinLog(ctx.workspaceName).filter((e) => e.text === t);
test.afterEach(() => { stopAllHolders(); });

function caseTest(title, fn, { seed, timeout } = {}) {
  test(title, async ({ page }) => {
    test.setTimeout(timeout || 170_000);
    const ctx = seedSession(uniqueTag(), seed);
    await ui.setStallNever();
    writeScenario(FAST);
    await fn(page, ctx);
  });
}
async function enqueue(page, text, key = 'Enter') { const b = box(page); await b.fill(text); await b.press(key); }
async function startFirst(page, text) { await ui.sendMessage(page, text); await expect(ui.stopBtn(page), '首条发出后应有停止键').toBeVisible({ timeout: 20_000 }); }
/** 排 n 条(Enter),每条等排队栏多出一行。 */
async function enqueueAll(page, list) { for (const [i, t] of list.entries()) { await enqueue(page, t); await expect(items(page), `排队栏应有 ${i + 1} 条`).toHaveCount(i + 1, { timeout: 15_000 }); } }
/** 等一切安静:停止键没有、排队栏空、记录里的轮数连续 2.5 秒不变。 */
async function settle(page, ctx, timeout = 70_000) {
  const t0 = Date.now(); let last = -1; let since = Date.now();
  for (;;) {
    const n = lastPrompts(ctx);
    const calm = (await ui.stopBtn(page).count()) === 0 && (await items(page).count()) === 0;
    if (n !== last || !calm) { last = n; since = Date.now(); } else if (Date.now() - since > 2500) return;
    if (Date.now() - t0 > timeout) throw new Error(`settle 超时:轮数 ${n},停止键 ${await ui.stopBtn(page).count()},排队栏 ${await items(page).count()}`);
    await sleepMs(300);
  }
}
const delivered = (ctx, text, ms = 3000) => expect.poll(() => stdinTexts(ctx, text).length, { message: `「${text}」应已交给命令行排队(命令行收到了)`, timeout: ms }).toBeGreaterThanOrEqual(1);
async function seedQueue(page, sid, entries) {
  await page.addInitScript(([s, e]) => { try { if (!sessionStorage.getItem('r223-seeded')) { localStorage.setItem('cgui-message-queue', JSON.stringify({ [s]: e })); sessionStorage.setItem('r223-seeded', '1'); } } catch { /* 忽略 */ } }, [sid, entries]);
}
async function pickRollbackItem(page, prompt, itemName) {
  const card = ui.userCards(page).filter({ hasText: prompt }).last();
  await expect(card, `应有含「${prompt}」的用户消息卡`).toBeVisible({ timeout: 15_000 });
  const t0 = Date.now(); let e = '';
  while (Date.now() - t0 < 10_000) {
    try { await card.hover({ timeout: 1500 }); await card.getByTitle('回滚 / 重新编辑').click({ timeout: 1500 }); await page.getByRole('button', { name: itemName }).and(page.locator('button')).first().click({ timeout: 1500 }); return; } catch (x) { e = String(x.message).split('\n')[0]; await page.waitForTimeout(150); }
  }
  throw new Error(`没点到菜单项 ${itemName}:${e}`);
}

caseTest('G1 回合进行中连发三条:排队栏依次显示三条;这一轮结束后合成一个用户气泡(三段按发送顺序换行)、模型只回复一次、排队栏清空', async (page, ctx) => {
  const q = ['G1 甲', 'G1 乙', 'G1 丙'];
  await ui.openCtxSession(page, ctx);
  await startFirst(page, 'G1 首条 SLOW5');
  await enqueueAll(page, q);
  const bar = await items(page).allInnerTexts();
  q.forEach((t, i) => expect(bar[i], `排队栏第 ${i + 1} 行应是「${t}」`).toContain(t));
  await settle(page, ctx);
  const ownRows = texts(ctx).filter((t) => t !== `${ctx.marker} 历史第 1 条`); // 排除夹具预置的历史提问,只比本用例自己产生的提问行
  expect(ownRows, '会话记录(本用例产生的提问行):首条 + 一条合并的提问').toEqual(['G1 首条 SLOW5', q.join('\n')]);
  await expect.poll(() => ui.userCards(page).filter({ hasText: q[0] }).count(), { message: '界面上含「甲」的用户气泡只有一个', timeout: 20_000 }).toBe(1);
  const card = await ui.userCards(page).filter({ hasText: q[0] }).first().innerText();
  expect(q.every((t) => card.includes(t)), `这一个气泡里应含三段(实际:${card})`).toBe(true);
  expect(await ui.roundsDone(page), '模型一共回复两次(首条一次 + 合并后一次)').toBe(2);
  expect(await items(page).count(), '排队栏清空').toBe(0);
});

caseTest('G2 Cmd/Ctrl+Enter 发出的条目显示在排队栏最前,先于其余排队消息被处理', async (page, ctx) => {
  await ui.openCtxSession(page, ctx);
  await startFirst(page, 'G2 首条 SLOW4');
  await enqueueAll(page, ['G2 甲', 'G2 乙']);
  await enqueue(page, 'G2 急件', 'ControlOrMeta+Enter');
  await expect.poll(async () => (await items(page).first().innerText().catch(() => '')).includes('G2 急件'), { message: '排队栏第一行应是「G2 急件」', timeout: 15_000 }).toBe(true);
  await settle(page, ctx);
  const ts = texts(ctx);
  const at = (s) => ts.findIndex((t) => t.includes(s));
  expect(at('G2 急件') > 0 && at('G2 急件') < at('G2 甲'), `「急件」应先于「甲」被处理(提问行顺序 ${JSON.stringify(ts)})`).toBe(true);
});

for (const [id, label, act] of [
  ['G3', '点「从队列删除」', async (page, q1) => { await itemOf(page, q1).locator('button[title="从队列删除"]').click(); }],
  ['G4', '点「取出到输入框重新编辑」', async (page, q1) => { await itemOf(page, q1).locator('button[title="取出到输入框重新编辑"]').click(); await expect(box(page), '文字应回到输入框').toHaveValue(q1, { timeout: 15_000 }); }],
  ['G5', '按 ↑ 召回', async (page, q1) => { await box(page).press('ArrowUp'); await expect(box(page), '文字应回到输入框').toHaveValue(q1, { timeout: 15_000 }); }],
]) {
  caseTest(`${id} 已交给命令行的排队消息${label}:撤回成功后移出排队栏,命令行收到原生撤回,这条消息之后不会被处理;另一条排队消息照常处理`, async (page, ctx) => {
    const q1 = `${id} 要取回的`; const q2 = `${id} 留下的`;
    await ui.openCtxSession(page, ctx);
    await startFirst(page, `${id} 首条 SLOW8`);
    await enqueueAll(page, id === 'G5' ? [q1] : [q1, q2]);
    await delivered(ctx, q1);
    const u = stdinTexts(ctx, q1)[0].uuid;
    await act(page, q1);
    await expect(itemOf(page, q1), '取回后排队栏不再有这条').toHaveCount(0, { timeout: 15_000 });
    await expect.poll(() => cancelsOf(ctx).includes(u), { message: '命令行应收到对它的原生撤回(cancel_async_message)', timeout: 10_000 }).toBe(true);
    await settle(page, ctx);
    expect(texts(ctx).some((t) => t.includes(q1)), `命令行不能处理被取回的消息(提问行 ${JSON.stringify(texts(ctx))})`).toBe(false);
    if (id !== 'G5') expect(texts(ctx).filter((t) => t === q2).length, '没取回的那条处理一次').toBe(1);
  });
}

caseTest('G6 点 ⚡ 把排着的消息改为并入当前轮:命令行撤回旧编号、再以默认优先级收到同一文字,在工具边界并入(会话记录里一条 queued_command,没有单独的提问行)', async (page, ctx) => {
  const q1 = 'G6 要并入的';
  await ui.openCtxSession(page, ctx);
  await startFirst(page, 'G6 首条 SLOW6 TOOL');
  await enqueueAll(page, [q1]);
  await delivered(ctx, q1);
  const u = stdinTexts(ctx, q1)[0].uuid;
  await page.getByRole('button', { name: /并入/ }).first().click();
  await expect.poll(() => stdinTexts(ctx, q1).length, { message: '并入后命令行应再收到一次同一文字', timeout: 15_000 }).toBe(2);
  expect(stdinTexts(ctx, q1)[1].priority, '第二次不带 later').not.toBe('later');
  expect(cancelsOf(ctx), '旧编号被原生撤回').toContain(u);
  await settle(page, ctx);
  const att = recordsOf(ctx).filter((r) => r.type === 'attachment' && r.attachment && r.attachment.type === 'queued_command');
  expect(att.map((a) => a.attachment.prompt), '并入一次').toEqual([q1]);
  expect(texts(ctx).some((t) => t.includes(q1)), '没有为它另起一轮').toBe(false);
});

caseTest('G7 回复进行中点停止:当前这一轮停下(记录里有中断标记),排着的消息随后照常处理一次,命令行进程没有被中止(只启动过一次,中断请求不带 cancel_queued)', async (page, ctx) => {
  const q1 = 'G7 排着的';
  await ui.openCtxSession(page, ctx);
  await startFirst(page, 'G7 首条 SLOW12');
  await enqueueAll(page, [q1]);
  await delivered(ctx, q1, 2000).catch(() => {});
  await ui.stopBtn(page).first().click();
  await expect.poll(() => recordsOf(ctx).some((r) => r.type === 'user' && JSON.stringify(r.message).includes('[Request interrupted')), { message: '被停的那一轮应有中断标记', timeout: 20_000 }).toBe(true);
  await settle(page, ctx);
  expect(texts(ctx).filter((t) => t === q1).length, '排着的消息随后处理一次').toBe(1);
  // 读斜杠命令清单的短进程带 --no-session-persistence(不处理消息、不落盘),不是对话进程;对话进程不带它。按启动参数认,不按先后。
  const convLaunches = launchLog(ctx.workspaceName).filter((l) => !(Array.isArray(l.argv) && l.argv.includes('--no-session-persistence')));
  expect(convLaunches.length, `这个会话的对话进程没有被中止重启(启动记录 ${JSON.stringify(convLaunches.map((l) => ({ pid: l.pid, sid: l.sid })))})`).toBe(1);
  expect(controlLog(ctx.workspaceName).filter((c) => c.subtype === 'interrupt' && c.cancel_queued === true).length, '主停止键发普通中断').toBe(0);
  expect(await ui.roundsDone(page), '排队那一轮的回复显示在对话流里').toBeGreaterThanOrEqual(1);
});

caseTest('G8 回复进行中切到别的会话:排着的消息照常在这一轮之后被处理,恰好一次;被切到的会话没有多出提问', async (page, ctx) => {
  const other = seedSession(uniqueTag());
  const q1 = 'G8 排着的';
  await ui.openCtxSession(page, ctx);
  await startFirst(page, 'G8 首条 SLOW4');
  await enqueueAll(page, [q1]);
  await ui.openSession(page, other);
  await expect.poll(() => texts(ctx).filter((t) => t === q1).length, { message: '切走之后排着的消息仍应被处理', timeout: 60_000 }).toBe(1);
  await sleepMs(4000);
  expect(texts(ctx).filter((t) => t === q1).length, '只处理一次').toBe(1);
  expect(texts(other), '另一会话没有多出提问').toEqual([`${other.marker} 历史第 1 条`]);
});

caseTest('G9 回复进行中切模型:正在跑的这一轮不受影响(仍用原模型),排着的消息按新模型处理', async (page, ctx) => {
  const q1 = 'G9 排着的';
  await ui.openCtxSession(page, ctx);
  const btn = page.locator('[data-testid="pane"] [data-cgui="model-selector"][data-tour="model-selector"] button[title^="模型:"]').first();
  const cur = ((await btn.getAttribute('title')) || '').replace(/^模型:\s*/, '').split('（')[0].trim();
  const target = cur === 'haiku' ? 'Sonnet (alias)' : 'Haiku (alias)';
  await startFirst(page, 'G9 首条 SLOW6');
  await enqueueAll(page, [q1]);
  await btn.click();
  const popover = page.locator('.glass-popover').filter({ hasText: '选择模型' }).last();
  await expect(popover, '点击模型按钮后应弹出「选择模型」菜单').toBeVisible({ timeout: 10_000 });
  await popover.getByRole('button').filter({ hasText: target }).first().click();
  await settle(page, ctx);
  const turns = turnLog(ctx.workspaceName);
  expect(turns.length, '两轮(首条、排着的)').toBe(2);
  expect(turns[0].model, '首轮仍是切换前的模型').not.toBe(turns[1].model);
  const asst = recordsOf(ctx).filter((r) => r.type === 'assistant');
  expect(asst[0].message.model, '首轮的回复记录用的是首轮开始时的模型').toBe(turns[0].model);
  expect(texts(ctx).filter((t) => t === q1).length, '排着的消息处理一次').toBe(1);
});

caseTest('G10 重开应用(后端被强杀、重载页面):命令行已经处理掉的排队消息不再发第二次,排队栏里没有它', async (page, ctx) => {
  const q1 = 'G10 排着的';
  await ui.openCtxSession(page, ctx);
  await startFirst(page, 'G10 首条 SLOW2');
  await enqueueAll(page, [q1]);
  await delivered(ctx, q1, 4000).catch(() => {});
  await restartBackend('SIGKILL');
  await ui.openCtxSession(page, ctx);
  await expect.poll(() => texts(ctx).filter((t) => t === q1).length, { message: '孤儿命令行或页面应把它处理一次', timeout: 70_000 }).toBeGreaterThanOrEqual(1);
  await sleepMs(9000);
  expect(texts(ctx).filter((t) => t === q1).length, '会话记录里只处理一次').toBe(1);
  expect(stdinTexts(ctx, q1).length, '命令行总共只收到一次(不重发)').toBe(1);
  expect(await items(page).count(), '排队栏里没有它').toBe(0);
});

caseTest('G11 重开应用(后端优雅退出、重载页面):命令行还没处理的消息放回排队栏,之后只处理一次', async (page, ctx) => {
  const q1 = 'G11 排着的';
  await ui.openCtxSession(page, ctx);
  await startFirst(page, 'G11 首条 SLOW8');
  await enqueueAll(page, [q1]);
  await delivered(ctx, q1, 4000).catch(() => {});
  await restartBackend('SIGTERM');
  await ui.openCtxSession(page, ctx);
  await expect(itemOf(page, q1), '放回排队栏').toHaveCount(1, { timeout: 20_000 });
  await expect.poll(() => texts(ctx).filter((t) => t === q1).length, { message: '这一轮之后照常发出', timeout: 100_000 }).toBeGreaterThanOrEqual(1);
  await sleepMs(4000);
  expect(texts(ctx).filter((t) => t === q1).length, '只处理一次').toBe(1);
});

caseTest('G12 合批后的提问是一个气泡:「编辑后重发」把合批全文(三段换行)填回输入框', async (page, ctx) => {
  const q = ['G12 甲', 'G12 乙'];
  await ui.openCtxSession(page, ctx);
  await startFirst(page, 'G12 首条 SLOW4');
  await enqueueAll(page, q);
  await settle(page, ctx);
  await pickRollbackItem(page, q[0], /编辑后重发/);
  await expect(box(page), '输入框应是合批全文').toHaveValue(q.join('\n'), { timeout: 15_000 });
});

caseTest('G13 升级迁移:页面本地已有的旧排队条目(没有交付信息)不丢,进入会话后照常发出一次', async (page, ctx) => {
  await seedQueue(page, ctx.sid, [{ text: 'G13 旧排队', queuedAt: Date.now() - 60_000, queueId: 'g13-old' }]);
  await ui.openCtxSession(page, ctx);
  await expect.poll(() => texts(ctx).filter((t) => t === 'G13 旧排队').length, { message: '旧条目应被发出并处理', timeout: 60_000 }).toBe(1);
  await sleepMs(3000);
  expect(texts(ctx).filter((t) => t === 'G13 旧排队').length, '只发一次').toBe(1);
  expect(await items(page).count(), '排队栏清空').toBe(0);
});

caseTest('G14 升级迁移:旧版「已并入」(steerState:accepted、steerId 大写)的条目,命令行记录里已有这条提问 → 判为已处理,从排队栏移除,不重发', async (page, ctx) => {
  const u = rid();
  const seed = seedSession(uniqueTag(), { lines: (c) => [c.mk.user(c.u0, null, `${c.marker} 历史第 1 条`, new Date().toISOString()), c.mk.asst(c.a0, c.u0, 'R223 历史回复。', new Date().toISOString()), c.mk.user(u, c.a0, 'G14 已并入', new Date().toISOString())] });
  ageFile(seed);
  await seedQueue(page, seed.sid, [{ text: 'G14 已并入', queuedAt: Date.now() - 60_000, queueId: 'g14', steerId: u.toUpperCase(), steerState: 'accepted', acceptedAt: Date.now() - 50_000 }]);
  await ui.openCtxSession(page, seed);
  await expect(items(page), '已处理的条目应从排队栏移除').toHaveCount(0, { timeout: 30_000 });
  await sleepMs(6000);
  expect(stdinLog(seed.workspaceName), '不能重发').toEqual([]);
  expect(texts(seed).filter((t) => t === 'G14 已并入').length, '记录里仍只有原来那一条').toBe(1);
  void ctx;
});

caseTest('G16 命令行还在为会话干活(有进程登记、会话文件久未写):页面本地已交付的条目显示「命令行仍在处理这个会话…」、不放回不重发;命令行退出后才只发出一次', async (page, ctx) => {
  ageFile(ctx);
  const reg = plantRegistration(ctx.sid);
  const msg = '命令行仍在处理这个会话，处理完后再核对这条消息。';
  await seedQueue(page, ctx.sid, [{ text: 'G16 已交付的', queuedAt: Date.now() - 30_000, queueId: 'g16', delivery: { uuid: rid(), prev: [], mode: 'later', pid: '4242', at: Date.now() - 30_000, state: 'queued' } }]);
  await ui.openCtxSession(page, ctx);
  await expect(itemOf(page, 'G16 已交付的'), `状态行应是「${msg}」`).toContainText(msg, { timeout: 25_000 });
  await sleepMs(7000);
  expect(stdinLog(ctx.workspaceName), '命令行仍在干活时不重发').toEqual([]);
  await expect(itemOf(page, 'G16 已交付的'), '条目还在排队栏').toHaveCount(1);
  reg.stop();
  await expect.poll(() => texts(ctx).filter((t) => t === 'G16 已交付的').length, { message: '命令行退出后应发出', timeout: 60_000 }).toBe(1);
  await sleepMs(3000);
  expect(stdinTexts(ctx, 'G16 已交付的').length, '只发一次').toBe(1);
});

// ───────────────────────── 第二批(INTERFACE 3.13 第 17–26 条)新增 ─────────────────────────
caseTest('N2 旧版命令行(能力表不含 msg_lifecycle_v1):回复进行中回车两条 → 排队栏两条;这一轮结束后两条各发一轮(两个提问气泡、模型回复两次),排队栏清空;之后再发一条能正常发出', async (page, ctx) => {
  writeScenario({ ...FAST, noLifecycleCap: true });
  const q = ['N2 甲', 'N2 乙'];
  await ui.openCtxSession(page, ctx);
  await startFirst(page, 'N2 首条 SLOW4');
  await sleepMs(600); // 让后端读到这个进程的 system/init
  await enqueueAll(page, q);
  const bar = await items(page).allInnerTexts();
  q.forEach((t, i) => expect(bar[i], `排队栏第 ${i + 1} 行应是「${t}」`).toContain(t));
  await settle(page, ctx);
  const ownRows = texts(ctx).filter((t) => t !== `${ctx.marker} 历史第 1 条`);
  expect(ownRows, '会话记录(本用例产生的提问行):首条 + 甲 + 乙各一轮,不合并').toEqual(['N2 首条 SLOW4', 'N2 甲', 'N2 乙']);
  await expect.poll(() => ui.userCards(page).filter({ hasText: 'N2 甲' }).count(), { message: '含「甲」的用户气泡一个', timeout: 20_000 }).toBe(1);
  expect(await ui.userCards(page).filter({ hasText: 'N2 乙' }).count(), '含「乙」的用户气泡一个').toBe(1);
  expect(await ui.userCards(page).filter({ hasText: 'N2 甲' }).first().innerText(), '甲的气泡里没有乙').not.toContain('N2 乙');
  expect(await ui.roundsDone(page), '模型一共回复三次(首条、甲、乙各一次)').toBe(3);
  expect(await items(page).count(), '排队栏清空').toBe(0);
  expect(stdinTexts(ctx, 'N2 甲').map((e) => e.priority), '旧版命令行从没收到过 later 消息').not.toContain('later');
  await ui.sendMessage(page, 'N2 之后再发一条');
  await expect.poll(() => texts(ctx).filter((t) => t === 'N2 之后再发一条').length, { message: '之后再发一条应正常发出并处理', timeout: 40_000 }).toBe(1);
  await settle(page, ctx);
  expect(await ui.roundsDone(page), '再多一次回复').toBe(4);
});

caseTest('N9 队首是带 fromReconcile 的本地待发条目(它的编号在会话记录里已处理),回合进行中点 ⚡:先再核一次,条目被移除,命令行没有收到它', async (page, ctx) => {
  const u = rid(); const t = 'N9 已处理的';
  await startTurn(ctx, 'N9 首条 SLOW20'); // 先让命令行在跑,页面一打开就是回合进行中
  await seedQueue(page, ctx.sid, [{ text: t, queuedAt: Date.now() - 60_000, queueId: 'n9', fromReconcile: { uuids: [u], since: Date.now() - 120_000 } }]);
  await ui.openCtxSession(page, ctx);
  await expect(itemOf(page, t), '排队栏里应有这条').toHaveCount(1, { timeout: 20_000 });
  await expect(ui.stopBtn(page), '前提:页面认为回合在进行').toBeVisible({ timeout: 15_000 });
  fs.appendFileSync(ctx.file, `${JSON.stringify(ctx.mk.user(u, ctx.a0, t, new Date().toISOString()))}\n`); // 此时会话记录里才出现这个编号:它已被处理
  await page.getByRole('button', { name: /并入/ }).first().click();
  await expect(itemOf(page, t), '再核后条目应被移除(而不是并入)').toHaveCount(0, { timeout: 15_000 });
  await sleepMs(3000);
  expect(stdinTexts(ctx, t).length, '命令行不能收到它').toBe(0);
});
