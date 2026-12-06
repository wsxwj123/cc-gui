// r217-native-rollback 页面验收 P1–P14:回退改走命令行原生的「从那条消息处另起分支」。
// 只依据 BRIEF 与 INTERFACE:通过页面(文案 / role / title / data-* 锚点)、页面发出的请求、会话记录文件、回退点文件、工作区文件、假命令行的三份日志观测。
// 接口 3.2「各入口成功之后做什么」:「仅回退消息」「回退消息和文件」成功后自动重发原消息(这次发送以回退点续接,这一轮结束后回退点被删);
// 「编辑后重发」点菜单只回填;回到检查点成功后不重发,回退点留到下一次发送。用例按此严格断言(waitResend 等不到重发即失败)。
import fs from 'node:fs';
import { test, expect } from '@playwright/test';
import { seedSession, writeScenario, requestAbort, readFile, recordsOf, userRowOf, stdinLog, launchLog, controlLog, argValue, uniqueTag, rid, ISO, readRewindPoint, rewindFile, rewindDir, appendRecords } from './helpers/fixtures.mjs';
import * as ui from './helpers/runtime.mjs';
import { trackChat, cardCount, previewAndCommit, messagesOf, REASONS, REJECT_TEXT, cpFailNotice, cpFileOnlyNotice, COMPACT_CONFIRM, REWIND_CLEARED, sleepMs } from './helpers/common.mjs';

const FAST = { chunkCount: 3, chunkIntervalMs: 100 };
const SLOW = { chunkCount: 80, chunkIntervalMs: 500 };
const APPEND = { ...FAST, appendFile: 'note.txt' };

/** 每个用例一个全新工作区与会话;收场让假命令行把遗留回合收尾。 */
function caseTest(title, fn, { scenario = FAST, seed } = {}) {
  test(title, async ({ page }) => {
    const ctx = seedSession(uniqueTag(), seed);
    try {
      await ui.setStallNever();
      writeScenario(scenario);
      ctx.stub = await ui.installFileStubs(page, ctx);   // r228:文件预演 / 还原与「检查点」条目由桩按接口 3.2.1 / 3.2.2 应答(假命令行不做文件备份)
      await fn(page, ctx);
    } finally { requestAbort(ctx.workspaceName); }
  });
}
const msgs = (ctx) => [1, 2, 3].map((i) => `${ctx.marker} 第${i}条`);
/** 打开会话并依次发 texts,每条等本轮结束。 */
async function rounds(page, ctx, texts) {
  await ui.openCtxSession(page, ctx);
  for (const [i, t] of texts.entries()) { await ui.sendMessage(page, t); await ui.waitRoundDone(page, i + 1); }
}
const lastAssistant = (ctx) => recordsOf(readFile(ctx)).filter((r) => r && r.type === 'assistant').pop();
const userRows = (ctx, text) => recordsOf(readFile(ctx)).filter((r) => r && r.type === 'user' && r.message && r.message.content === text);
/** 点回退后等页面自动重发这条:假命令行收到同文字、编号不同于 oldUuid 的消息(接口 3.2)。等不到(或页面先出现了失败提示)即用例失败,返回新消息的编号。 */
async function waitResend(page, ctx, text, oldUuid, ms = 30_000) {
  const find = () => stdinLog(ctx.workspaceName).find((e) => e.text === text && e.uuid && e.uuid !== oldUuid);
  await expect.poll(async () => (find() ? 'resent' : ((await ui.bodyText(page)).includes(ui.TRIM_FAILED) ? 'failed-notice' : 'waiting')), { message: `「${text}」应被自动重发(命令行收到同文字、新编号的消息);页面不应出现「${ui.TRIM_FAILED}」`, timeout: ms }).toBe('resent');
  return find().uuid;
}
/** 等 text 的一条编号不同于 oldUuid 的提问行写下、且它之后出现 last-prompt(这一轮跑完)。 */
async function waitNewRound(ctx, text, oldUuid) {
  await expect.poll(() => {
    const recs = recordsOf(readFile(ctx));
    const at = recs.findIndex((r) => r && r.type === 'user' && r.message && r.message.content === text && r.uuid !== oldUuid);
    return at >= 0 && recs.slice(at).some((r) => r && r.type === 'last-prompt');
  }, { message: `「${text}」的新一轮应跑完`, timeout: 40_000 }).toBe(true);
}
const chainOf = (ctx, uuid) => { const byId = new Map(recordsOf(readFile(ctx)).filter((r) => r && r.uuid).map((r) => [r.uuid, r])); const out = []; for (let c = byId.get(uuid); c; c = byId.get(c.parentUuid)) out.push(c.uuid); return out; };
const restartedWith = (ctx, fork, drops) => launchLog(ctx.workspaceName).some((l) => argValue(l.argv, '--resume-session-at') === fork && argValue(l.argv, '--resume-drops-turn') === drops);

/** 共用收尾(接口 3.2):页面自动重发原消息;重发这一轮以回退点续接,提问行挂在回退点下,这一轮结束后回退点文件被删;界面是重发后的这一轮;重新载入后同样。 */
async function finishAndVerify(page, ctx, { text, oldRow, original, others }) {
  const newUuid = await waitResend(page, ctx, text, oldRow.uuid);
  await waitNewRound(ctx, text, oldRow.uuid);
  expect(await ui.bodyText(page), '页面不应出现「会话记录裁剪失败」').not.toContain(ui.TRIM_FAILED);
  expect(readFile(ctx).startsWith(original), '回退不改写会话记录:点回退前的字节必须原样保留在文件开头').toBe(true);
  const newRow = userRows(ctx, text).find((r) => r.uuid === newUuid);
  expect(newRow, '重发的那条(新编号)应写进会话记录').toBeTruthy();
  expect(newRow.parentUuid, '重发的提问行挂在回退点之下').toBe(oldRow.parentUuid);
  expect(restartedWith(ctx, oldRow.parentUuid, oldRow.uuid), '重发应以续接参数冷启动:--resume-session-at=<回退点> 与 --resume-drops-turn=<被回退那一轮的提问编号>').toBe(true);
  expect(stdinLog(ctx.workspaceName).filter((e) => e.text === text && e.uuid === newUuid).length, '重发的消息只交给命令行一次').toBe(1);
  await expect.poll(() => fs.existsSync(rewindFile(ctx.sid)), { message: '重发这一轮结束后回退点文件应被删', timeout: 25_000 }).toBe(false);
  await expect.poll(() => cardCount(page, text), { message: `重发后界面上「${text}」只显示一次(被回退的旧那条不再显示)`, timeout: 20_000 }).toBe(1);
  await ui.openCtxSession(page, ctx);
  for (const m of others) expect(await cardCount(page, m), `重新载入后之前的「${m}」应仍在`).toBe(1);
  expect(await cardCount(page, text), `重新载入后「${text}」只显示一次(被回退的旧那条在废弃分支上,不再显示)`).toBe(1);
  expect(await ui.roundsDone(page), '重新载入后模型回复的轮数 = 之前的几轮 + 重发的这一轮').toBe(others.length + 1);
  return { newUuid, newRow };
}

// P1:回合结束后「仅回退消息」。
caseTest('P1 回合结束后仅回退第三条:页面自动重发第三条(以回退点续接、提问行挂在回退点下),点回退前的会话记录字节原样保留,这一轮结束后回退点文件被删,界面与重新载入后都只有第一、二条与重发的第三条', async (page, ctx) => {
  const [m1, m2, m3] = msgs(ctx);
  await rounds(page, ctx, [m1, m2, m3]);
  const original = readFile(ctx);
  const row3 = userRowOf(ctx, m3);
  await ui.pickRollbackItem(page, m3, ui.ROLLBACK_MESSAGE, { what: 'P1' });
  await finishAndVerify(page, ctx, { text: m3, oldRow: row3, original, others: [m1, m2] });
});

// P2:回退后、发送前重新载入页面(用「回到检查点」造出待生效回退点:接口 3.2 写明它成功后不重发,回退点留到下一次发送)。
caseTest('P2 回到第三条的检查点后、发送前重新载入页面:仍不显示第三条;回退点文件字段(种类、回退点、提问编号、末端编号)与权限正确;没有重发;会话记录一个字节没动', async (page, ctx) => {
  const [m1, m2, m3] = msgs(ctx);
  await rounds(page, ctx, [m1, m2, m3]);
  const original = readFile(ctx);
  const row3 = userRowOf(ctx, m3);
  const leaf = lastAssistant(ctx).uuid;
  const sent = stdinLog(ctx.workspaceName).length;
  await ui.restoreCheckpoint(page, m3);
  await expect(page.getByText(ui.successNotice()).first(), `应弹出「${ui.successNotice()}」`).toBeVisible({ timeout: 30_000 });
  const pt = readRewindPoint(ctx.sid);
  expect(pt, '回退点文件').toMatchObject({ v: 1, sessionId: ctx.sid, projectHash: ctx.hash, targetUuid: row3.uuid, kind: 'turn', forkAtUuid: row3.parentUuid, dropsTurnUuid: row3.uuid, leafUuid: leaf });
  expect((fs.statSync(rewindFile(ctx.sid)).mode & 0o777).toString(8), '回退点文件权限').toBe('600');
  expect((fs.statSync(rewindDir()).mode & 0o777).toString(8), '回退点目录权限').toBe('700');
  expect(readFile(ctx).startsWith(original), '原有字节不变').toBe(true);
  await page.waitForTimeout(2_000);
  expect(stdinLog(ctx.workspaceName).length, '回到检查点成功后不重发,命令行没有收到新消息').toBe(sent);
  expect(readRewindPoint(ctx.sid), '回退点留到下一次发送(此时仍在)').not.toBeNull();
  await ui.openCtxSession(page, ctx);
  expect(await cardCount(page, m1), '第一条应在').toBe(1);
  expect(await cardCount(page, m2), '第二条应在').toBe(1);
  expect(await cardCount(page, m3), '第三条重新载入后不应显示').toBe(0);
  expect(await ui.roundsDone(page), '模型回复只剩两轮').toBe(2);
}, { scenario: APPEND });

// P3:回合进行中回退。
caseTest('P3 回合进行中仅回退本轮已写进记录的第二条:先停回合(命令行收到中断请求),之后结果同 P1:自动重发、字节保留、按回退点续接', async (page, ctx) => {
  const [m1, m2] = msgs(ctx);
  await rounds(page, ctx, [m1]);
  writeScenario(SLOW);
  await ui.sendMessage(page, m2);
  await expect.poll(() => !!userRowOf(ctx, m2), { message: '第二条应已被假命令行写进会话记录', timeout: 20_000 }).toBe(true);
  const original = readFile(ctx);
  const row2 = userRowOf(ctx, m2);
  writeScenario(FAST); // 之后重发 / 新发的那一轮快点结束
  await ui.pickRollbackItem(page, m2, ui.ROLLBACK_MESSAGE, { what: 'P3' });
  await finishAndVerify(page, ctx, { text: m2, oldRow: row2, original, others: [m1] });
  expect(controlLog(ctx.workspaceName).some((c) => c.subtype === 'interrupt'), '回合进行中回退应先停回合:命令行应收到 interrupt').toBe(true);
}, { scenario: FAST });

// P4:编辑后重发。
caseTest('P4 编辑后重发第三条:点菜单只回填输入框、此时会话记录与回退点都没动;按发送后命令行只收到一次改后的文字,以回退点续接,原第三条不再显示', async (page, ctx) => {
  const [m1, m2, m3] = msgs(ctx);
  const edited = `${ctx.marker} 改写后的第三条`;
  await rounds(page, ctx, [m1, m2, m3]);
  const original = readFile(ctx);
  const row3 = userRowOf(ctx, m3);
  await ui.pickRollbackItem(page, m3, ui.ROLLBACK_EDIT, { what: 'P4' });
  const box = ui.composerBox(page).last();
  await expect(box, '「编辑后重发」应把原文放回输入框').toHaveValue(m3, { timeout: 20_000 });
  expect(readFile(ctx), '只回填时会话记录一个字节都不应变').toBe(original);
  expect(readRewindPoint(ctx.sid), '只回填时不应写回退点').toBeNull();
  await box.fill(edited);
  await box.press('Enter');
  await ui.confirmFileRewindDialog(page, '还原并发送');   // r228:编辑后重发在点发送时弹确认(接口 3.1.2)
  await waitNewRound(ctx, edited, row3.uuid);
  expect(stdinLog(ctx.workspaceName).filter((e) => e.text === edited).length, '命令行只收到一次改后的文字').toBe(1);
  expect(restartedWith(ctx, row3.parentUuid, row3.uuid), '以回退点续接').toBe(true);
  expect(userRows(ctx, edited)[0].parentUuid, '改后的提问行接在回退点之后').toBe(row3.parentUuid);
  expect(readFile(ctx).startsWith(original), '原有字节不变').toBe(true);
  await ui.openCtxSession(page, ctx);
  expect(await cardCount(page, m3), '原第三条不再显示').toBe(0);
  expect(await cardCount(page, edited), '改后的消息显示一次').toBe(1);
});

// P5:回退消息和文件。
caseTest('P5 回退消息和文件(第三条):对第三条发出文件预演与真还原(文件由桩应答),会话记录没有被改写', async (page, ctx) => {
  const [m1, m2, m3] = msgs(ctx);
  await rounds(page, ctx, [m1, m2, m3]);
  await expect.poll(() => fs.readFileSync(ctx.note, 'utf8'), { message: '三轮之后 note.txt 应有三行追加', timeout: 10_000 }).toBe(`v0\nR:${m1}\nR:${m2}\nR:${m3}\n`);
  const original = readFile(ctx);
  const row3 = userRowOf(ctx, m3);
  writeScenario(FAST); // 之后重发的那一轮不再往 note.txt 追加,文件内容只反映「还原到了哪张快照」
  await ui.pickRollbackItem(page, m3, ui.ROLLBACK_BOTH, { what: 'P5' });
  await ui.confirmFileRewindDialog(page, '回退');   // r228:先预演再弹确认(接口 3.1.2)
  const newUuid = await waitResend(page, ctx, m3, row3.uuid);
  await waitNewRound(ctx, m3, row3.uuid);
  expect(await ui.bodyText(page), '页面不应出现「会话记录裁剪失败」').not.toContain(ui.TRIM_FAILED);
  expect(ctx.stub.rec.restores, '应对被回退的第三条发出一次真还原,带预演清单的 previewHash').toMatchObject([{ messageUuid: row3.uuid, dryRun: false, expectedHash: ctx.stub.previewHash }]);
  expect(readFile(ctx).startsWith(original), '会话记录原有字节不变').toBe(true);
  expect(userRows(ctx, m3).find((r) => r.uuid === newUuid).parentUuid, '重发的提问行挂在回退点之下').toBe(row3.parentUuid);
  expect(restartedWith(ctx, row3.parentUuid, row3.uuid), '重发以回退点续接').toBe(true);
  await expect.poll(() => fs.existsSync(rewindFile(ctx.sid)), { message: '重发这一轮结束后回退点文件应被删', timeout: 25_000 }).toBe(false);
  await expect.poll(() => cardCount(page, m3), { message: '界面上第三条只显示重发的这一条', timeout: 20_000 }).toBe(1);
}, { scenario: APPEND });

// P6:命令行拒绝。
caseTest('P6 命令行拒绝回退(回退消息和文件):页面出现裁剪失败句与「命令行拒绝」原因句;对话、会话记录、工作区文件都不变,没有回退点,不重发', async (page, ctx) => {
  const [m1, m2, m3] = msgs(ctx);
  await rounds(page, ctx, [m1, m2, m3]);
  const original = readFile(ctx);
  const note = fs.readFileSync(ctx.note, 'utf8');
  const sent = stdinLog(ctx.workspaceName).length;
  writeScenario({ ...FAST, rejectWith: REJECT_TEXT });
  await ui.pickRollbackItem(page, m3, ui.ROLLBACK_BOTH, { what: 'P6' });
  await ui.confirmFileRewindDialog(page, '回退');   // r228:先预演再弹确认(接口 3.1.2)
  await expect.poll(async () => (await ui.bodyText(page)).includes(ui.TRIM_FAILED_FULL), { message: `应出现「${ui.TRIM_FAILED_FULL}」`, timeout: 30_000 }).toBe(true);
  expect(await ui.bodyText(page), '应带命令行拒绝的原因句').toContain(REASONS.REJECTED);
  expect(readFile(ctx), '会话记录一个字节不变').toBe(original);
  expect(fs.readFileSync(ctx.note, 'utf8'), '工作区文件不应被还原').toBe(note);
  expect(ctx.stub.rec.restores, '对话预览被拒绝后不应真还原文件(顺序:先对话预览、后真还原)').toEqual([]);
  expect(readRewindPoint(ctx.sid), '不应写回退点').toBeNull();
  expect(await cardCount(page, m3), '界面上第三条仍在').toBe(1);
  expect(stdinLog(ctx.workspaceName).length, '失败后不应有重发').toBe(sent);
}, { scenario: APPEND });

// P7:回退一条还在命令行队列里的消息。
caseTest('P7 回退一条还在命令行队列里的第二条(慢回合、无工具边界):命令行收到撤回(撤回请求或带 cancel_queued 的中断),被撤回的这个编号从未写进记录,页面自动重发第二条(新编号),之后模型看到的对话链里没有被撤回的编号', async (page, ctx) => {
  const [m1, m2] = msgs(ctx);
  const posts = [];
  page.on('request', (r) => { if (r.method() === 'POST') { try { const b = JSON.parse(r.postData() || 'null'); if (b && JSON.stringify(b).includes(m2)) posts.push({ url: new URL(r.url()).pathname, body: b }); } catch { /* 非 JSON */ } } });
  await ui.openCtxSession(page, ctx);
  writeScenario(SLOW);
  await ui.sendMessage(page, m1);
  await expect.poll(() => stdinLog(ctx.workspaceName).length, { message: '命令行应收到第一条', timeout: 20_000 }).toBe(1);
  // 回合进行中直接按回车只会进页面自己的排队栏(还没交给命令行);按 Ctrl/Cmd+回车才是并入,立刻交给命令行,成为「还在命令行队列里的消息」
  const box = ui.composerBox(page).last();
  await box.fill(m2);
  await box.press('ControlOrMeta+Enter');
  await expect.poll(() => posts.length, { message: '页面应把第二条发往后端', timeout: 20_000 }).toBeGreaterThan(0);
  await expect.poll(() => stdinLog(ctx.workspaceName).some((e) => e.text === m2), { message: `命令行应收到并入的第二条(请求 ${posts[0].url})`, timeout: 20_000 }).toBe(true);
  const q = stdinLog(ctx.workspaceName).find((e) => e.text === m2).uuid; // 交给命令行时的编号(接口 3.2:并入气泡用它)
  expect(q, '交给命令行的并入消息应带 uuid,否则命令行无法按编号撤回').toBeTruthy();
  await page.waitForTimeout(700);
  writeScenario(FAST);
  await ui.pickRollbackItem(page, m2, ui.ROLLBACK_MESSAGE, { what: 'P7' });
  const resentUuid = await waitResend(page, ctx, m2, q); // 接口 3.2:「仅回退消息」自动重发(撤回的是还在队列里的消息,没有回退点,重发不带续接参数)
  const ctl = controlLog(ctx.workspaceName);
  expect(ctl.some((c) => (c.subtype === 'cancel_async_message' && c.message_uuid === q) || (c.subtype === 'interrupt' && c.cancel_queued === true)), '命令行应收到对这条消息的撤回').toBe(true);
  expect(recordsOf(readFile(ctx)).some((r) => r && r.uuid === q), '会话记录里不应有这条消息的提问行(或并入附件)').toBe(false);
  expect(recordsOf(readFile(ctx)).some((r) => r && r.attachment && r.attachment.source_uuid === q), '也不应被并入成附件').toBe(false);
  await expect.poll(() => cardCount(page, m2), { message: '界面上第二条只有重发的一条', timeout: 20_000 }).toBe(1);
  await expect.poll(() => !!userRowOf(ctx, m2), { message: '重发的第二条应写进会话记录', timeout: 40_000 }).toBe(true);
  expect(userRowOf(ctx, m2).uuid, '写进记录的是重发的新编号,不是被撤回的旧编号').toBe(resentUuid);
  const m4 = `${ctx.marker} 之后的新消息`;
  // r223:回合进行中发的消息按新规则交给命令行排队(POST /api/chat/queue),不再走 POST /api/chat;
  // 这里要验的是「会话空闲时发新消息」,所以先等重发的第二条这一轮跑完(停止键消失),再发,仍走 POST /api/chat。
  await expect(ui.stopBtn(page), '重发的第二条这一轮应跑完(停止键消失)后再发新消息').toHaveCount(0, { timeout: 60_000 });
  await ui.sendMessage(page, m4);
  await expect.poll(() => !!userRowOf(ctx, m4), { message: '新消息应写进会话记录', timeout: 40_000 }).toBe(true);
  expect(chainOf(ctx, userRowOf(ctx, m4).uuid), '新消息所在链(模型看到的对话)里不应有被撤回的第二条').not.toContain(q);
});

// P8:回退一条还没交给命令行的消息。
caseTest('P8 回退一条还没交给命令行的消息(页面这次的 POST /api/chat 被拦住):放行后 409 CHAT_MESSAGE_WITHDRAWN,页面没有失败提示,假命令行从没收到这个编号', async (page, ctx) => {
  const [m1, m2] = msgs(ctx);
  await rounds(page, ctx, [m1]);
  const hold = { route: null, body: null };
  await page.route((u) => new URL(u).pathname === '/api/chat', async (route) => {
    if (route.request().method() === 'POST' && !hold.route) { hold.route = route; hold.body = JSON.parse(route.request().postData() || 'null'); } else await route.continue();
  });
  await ui.sendMessage(page, m2, { waitPost: false });
  await expect.poll(() => !!hold.route, { message: '第二条的 POST /api/chat 应被拦住', timeout: 30_000 }).toBe(true);
  await ui.pickRollbackItem(page, m2, ui.ROLLBACK_MESSAGE, { what: 'P8' });
  await page.waitForTimeout(3_000);
  const resp = await hold.route.fetch();
  const status = resp.status(); const json = await resp.json().catch(() => null);
  await hold.route.fulfill({ response: resp });
  await page.waitForTimeout(2_000);
  expect(status, '放行后的状态').toBe(409);
  expect(json, '放行后的应答').toEqual({ ok: false, code: 'CHAT_MESSAGE_WITHDRAWN', error: '这条消息已经回退，没有交给命令行' });
  const body = await ui.bodyText(page);
  expect(body, '页面不应出现回退失败提示').not.toContain(ui.TRIM_FAILED);
  expect(body, '页面不应把「已撤回」当成发送失败显示').not.toContain('CHAT_MESSAGE_WITHDRAWN');
  expect(stdinLog(ctx.workspaceName).some((e) => e.uuid === hold.body.messageUuid), '假命令行从没收到这个编号').toBe(false);
});

// P9:回到检查点。
caseTest('P9 回到第二条的检查点:对第二条发出文件还原请求,界面去掉第二条及之后,回退点文件指向第二条,成功弹窗为约定文字;会话记录没被改写', async (page, ctx) => {
  const [m1, m2, m3] = msgs(ctx);
  await rounds(page, ctx, [m1, m2, m3]);
  await expect.poll(() => fs.readFileSync(ctx.note, 'utf8'), { timeout: 10_000 }).toBe(`v0\nR:${m1}\nR:${m2}\nR:${m3}\n`);
  const original = readFile(ctx);
  const row2 = userRowOf(ctx, m2);
  const sent = stdinLog(ctx.workspaceName).length;
  await ui.restoreCheckpoint(page, m2);
  await expect(page.getByText(ui.successNotice()).first(), `应弹出「${ui.successNotice()}」`).toBeVisible({ timeout: 30_000 });
  expect(ctx.stub.rec.restores, '应对第二条发出一次真还原(文件由桩应答),带预演清单的 previewHash').toMatchObject([{ messageUuid: row2.uuid, dryRun: false, expectedHash: ctx.stub.previewHash }]);
  expect(await cardCount(page, m1), '界面上第一条仍在').toBe(1);
  expect(await cardCount(page, m2), '界面上不应还有第二条').toBe(0);
  expect(await cardCount(page, m3), '界面上不应还有第三条').toBe(0);
  expect(readRewindPoint(ctx.sid), '回退点文件').toMatchObject({ v: 1, targetUuid: row2.uuid, kind: 'turn', forkAtUuid: row2.parentUuid });
  expect(readFile(ctx).startsWith(original), '会话记录原有字节不变').toBe(true);
  await page.waitForTimeout(2_000);
  expect(stdinLog(ctx.workspaceName).length, '回到检查点成功后不重发:命令行没有收到新消息').toBe(sent);
  expect(readRewindPoint(ctx.sid), '回退点留到下一次发送(此时仍在)').not.toBeNull();
}, { scenario: APPEND });

// P10:回到检查点时命令行拒绝。
caseTest('P10 回到检查点时命令行拒绝:弹出「会话回退没有完成，文件与对话都保持原样。」句与拒绝原因句;工作区文件没有还原,没有回退点,第三条仍显示', async (page, ctx) => {
  const [m1, m2, m3] = msgs(ctx);
  await rounds(page, ctx, [m1, m2, m3]);
  const note = fs.readFileSync(ctx.note, 'utf8');
  const original = readFile(ctx);
  writeScenario({ ...FAST, rejectWith: REJECT_TEXT });
  await ui.restoreCheckpoint(page, m2);
  await expect.poll(async () => (await ui.bodyText(page)).includes(cpFailNotice()), { message: `应出现「${cpFailNotice()}」`, timeout: 30_000 }).toBe(true);
  expect(await ui.bodyText(page), '应带命令行拒绝的原因句').toContain(REASONS.REJECTED);
  expect(fs.readFileSync(ctx.note, 'utf8'), '工作区文件不应被还原').toBe(note);
  expect(ctx.stub.rec.restores, '对话预览被拒绝后不应真还原文件(顺序:先对话预览、后真还原)').toEqual([]);
  expect(readFile(ctx), '会话记录一个字节不变').toBe(original);
  expect(readRewindPoint(ctx.sid), '不应写回退点').toBeNull();
  expect(await cardCount(page, m3), '第三条仍显示').toBe(1);
}, { scenario: APPEND });

/** 点条目后等到「压缩之前」的确认框。接口 3.1.3 只写了这句确认本身;若实现先弹 3.1.2 的框(按钮「回到这里」),先点掉它。 */
async function reachCompactConfirm(page, confirm) {
  const end = Date.now() + 30_000;
  while (Date.now() < end) {
    if (await confirm().isVisible().catch(() => false)) return;
    const go = page.locator('[role="dialog"], [role="alertdialog"], dialog[open]').last().getByRole('button', { name: '回到这里', exact: true });
    if (await go.isVisible().catch(() => false)) await go.click().catch(() => {});
    await page.waitForTimeout(200);
  }
}
// P11:回到压缩之前的检查点。
caseTest('P11 回到压缩之前的检查点:弹确认句;点「取消」什么都不动;再来一次点「只还原文件」:文件还原、会话记录与界面不变、没有回退点、弹窗为约定文字', async (page, ctx) => {
  const [m1, m2] = msgs(ctx);
  await rounds(page, ctx, [m1, m2]);
  const a2 = lastAssistant(ctx).uuid;
  const [bd, sm, u3, a3] = [rid(), rid(), rid(), rid()];
  const post = `${ctx.marker} 压缩后的问`;
  appendRecords(ctx, [ctx.mk.boundary(bd, ISO(30)), ctx.mk.summary(sm, bd, ISO(31)), ctx.mk.user(u3, sm, post, ISO(32)), ctx.mk.asst(a3, u3, '压缩后的答', ISO(33))]);
  const original = readFile(ctx);
  const note = fs.readFileSync(ctx.note, 'utf8');
  expect(note, '夹具自检').toBe(`v0\nR:${m1}\nR:${m2}\n`);
  await ui.openCtxSession(page, ctx);
  const confirm = () => page.locator('[role="dialog"], [role="alertdialog"], dialog[open]').filter({ hasText: COMPACT_CONFIRM }).last();
  const row1 = userRowOf(ctx, m1);
  await ui.clickCheckpointEntry(page, m1);
  await reachCompactConfirm(page, confirm);
  await expect(confirm(), `应弹出确认「${COMPACT_CONFIRM}」`).toBeVisible({ timeout: 30_000 });
  await confirm().getByRole('button', { name: '取消' }).click();
  await page.waitForTimeout(1_500);
  expect(fs.readFileSync(ctx.note, 'utf8'), '点取消:工作区文件不动').toBe(note);
  expect(readFile(ctx), '点取消:会话记录不动').toBe(original);
  expect(await ui.bodyText(page), '点取消:不应弹出已回到检查点的提示').not.toContain('已回到检查点');
  expect(ctx.stub.rec.restores, '点取消:不真还原文件').toEqual([]);
  await ui.clickCheckpointEntry(page, m1);
  await reachCompactConfirm(page, confirm);
  await expect(confirm(), '再来一次应再弹确认').toBeVisible({ timeout: 30_000 });
  await confirm().getByRole('button', { name: '只还原文件' }).click();
  await expect(page.getByText(cpFileOnlyNotice()).first(), `应弹出「${cpFileOnlyNotice()}」`).toBeVisible({ timeout: 30_000 });
  expect(ctx.stub.rec.restores, '只还原文件:应对第一条发出一次真还原(文件由桩应答)').toMatchObject([{ messageUuid: row1.uuid, dryRun: false, expectedHash: ctx.stub.previewHash }]);
  expect(readFile(ctx), '会话记录不动').toBe(original);
  expect(readRewindPoint(ctx.sid), '不写回退点').toBeNull();
  expect(await cardCount(page, post), '界面上压缩后的消息仍在').toBe(1);
}, { scenario: APPEND });

// P12:回退后发送被命令行拒绝。
caseTest('P12 回退成功后发送被命令行拒绝(不认续接参数):黄字「回退没有生效…」,文字放回输入框,界面重新显示回退前的内容,回退点文件被删', async (page, ctx) => {
  const [m1, m2, m3] = msgs(ctx);
  await rounds(page, ctx, [m1, m2, m3]);
  const row3 = userRowOf(ctx, m3);
  const { sub } = await previewAndCommit(ctx, { uuid: row3.uuid }, { seenUuids: [row3.uuid] });
  expect(sub && sub.status, `提交(${sub && sub.text.slice(0, 300)})`).toBe(200);
  await ui.openCtxSession(page, ctx);
  expect(await cardCount(page, m3), '夹具自检:回退后第三条不显示').toBe(0);
  writeScenario({ ...FAST, unknownOptionExit: true });
  const next = `${ctx.marker} 回退后发的新消息`;
  await ui.sendMessage(page, next);
  await expect.poll(async () => (await ui.bodyText(page)).includes(REWIND_CLEARED), { message: `应出现「${REWIND_CLEARED}」`, timeout: 40_000 }).toBe(true);
  await expect(ui.composerBox(page).last(), '这条消息的文字应放回输入框').toHaveValue(next, { timeout: 10_000 });
  await expect.poll(() => cardCount(page, m3), { message: '界面应重新显示回退前的内容(第三条回来)', timeout: 20_000 }).toBe(1);
  expect(readRewindPoint(ctx.sid), '回退点文件应被删').toBeNull();
  expect(userRowOf(ctx, next), '这条消息没有发出,不应写进会话记录').toBeUndefined();
});

// P13:带废弃分支的会话。
caseTest('P13 终端里回退过、带废弃分支的会话:打开后只显示当前分支,旧分支上的问与答都不显示(会话文件所在目录与记录里 cwd 换算的目录不一致时,读历史同样只给当前分支)', async (page, ctx) => {
  const oldQ = `${ctx.marker} 旧分支的提问`; const newQ = `${ctx.marker} 新分支的提问`;
  // 接口 3.0.3 第 1 步:按 dir 读到 0 条时不给 dir 再读。同样的分支记录,cwd 字段改成不对应会话文件所在目录的路径,读历史仍应只给当前分支。
  const odd = seedSession(uniqueTag(), (c) => { const [u2, a2, u2b, a2b] = [rid(), rid(), rid(), rid()];
    const m = (r) => ({ ...r, cwd: '/r217-no-such-dir/elsewhere' });
    return [c.mk.user(c.u0, null, `${c.marker} 历史第 1 条`, ISO(1)), c.mk.asst(c.a0, c.u0, 'R217 历史回复。', ISO(2)), c.mk.user(u2, c.a0, `${c.marker} 旧分支的提问`, ISO(3)), c.mk.asst(a2, u2, '旧分支的回答', ISO(4)),
      c.mk.user(u2b, c.a0, `${c.marker} 新分支的提问`, ISO(5)), c.mk.asst(a2b, u2b, '新分支的回答', ISO(6))].map(m); });
  const oddRes = await messagesOf(odd);
  expect.soft(oddRes.status, `目录不一致的会话读历史(${oddRes.text.slice(0, 200)})`).toBe(200);
  expect.soft(oddRes.text, '目录不一致:当前分支的提问应显示').toContain(`${odd.marker} 新分支的提问`);
  expect.soft(oddRes.text, '目录不一致:分叉点之前的提问应显示').toContain(`${odd.marker} 历史第 1 条`);
  expect.soft(oddRes.text, '目录不一致:旧分支的提问不应出现').not.toContain(`${odd.marker} 旧分支的提问`);
  expect.soft(oddRes.text, '目录不一致:旧分支的回答不应出现').not.toContain('旧分支的回答');
  await ui.openCtxSession(page, ctx);
  await expect(ui.userCards(page).filter({ hasText: newQ }), '当前分支的提问应显示').toHaveCount(1, { timeout: 20_000 });
  expect(await cardCount(page, `${ctx.marker} 历史第 1 条`), '分叉点之前的提问应显示').toBe(1);
  expect(await cardCount(page, oldQ), '旧分支的提问不应显示').toBe(0);
  const text = await ui.messageList(page).innerText();
  expect(text, '当前分支的回答应显示').toContain('新分支的回答');
  expect(text, '旧分支的回答不应显示').not.toContain('旧分支的回答');
}, {
  seed: (c) => { const [u2, a2, u2b, a2b] = [rid(), rid(), rid(), rid()];
    return [c.mk.user(c.u0, null, `${c.marker} 历史第 1 条`, ISO(1)), c.mk.asst(c.a0, c.u0, 'R217 历史回复。', ISO(2)),
      c.mk.user(u2, c.a0, `${c.marker} 旧分支的提问`, ISO(3)), c.mk.asst(a2, u2, '旧分支的回答', ISO(4)),
      c.mk.user(u2b, c.a0, `${c.marker} 新分支的提问`, ISO(5)), c.mk.asst(a2b, u2b, '新分支的回答', ISO(6))]; },
});

// P14:回退第一条消息。
caseTest('P14 回退第一条消息:转成新草稿,原会话仍在会话列表里、重新打开内容不变,会话记录字节不变,没有回退点文件,命令行没被启动过', async (page, ctx) => {
  const first = `${ctx.marker} 历史第 1 条`;
  const originalRowTitle = await ui.openCtxSession(page, ctx);
  const original = readFile(ctx);
  await ui.pickRollbackItem(page, first, ui.ROLLBACK_MESSAGE, { what: 'P14' });
  await page.waitForTimeout(5_000);
  expect(await ui.bodyText(page), '页面不应出现回退失败提示').not.toContain(ui.TRIM_FAILED);
  expect(readFile(ctx), '会话记录字节一个都不变(含不追加无编号行:没起校验进程)').toBe(original);
  expect(fs.existsSync(rewindFile(ctx.sid)), '回退第一条不写回退点').toBe(false);
  expect(launchLog(ctx.workspaceName).filter((l) => argValue(l.argv, '--resume-session-at') !== undefined), '没有带续接截断参数的启动').toEqual([]);
  // 回退第一条后「仅回退消息」会自动重发,工作区里多出一个更新的会话并排到第一行:按原会话行的 title 挑,不点第一行。
  await ui.openCtxSession(page, ctx, { rowTitle: originalRowTitle });
  expect(await cardCount(page, first), '原会话仍在列表里,重新打开后第一条仍显示').toBe(1);
  await expect(ui.messageList(page)).toContainText('R217 历史回复', { timeout: 20_000 });
});
