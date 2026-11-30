// r216-rollback-time-anchor 页面验收 P1–P10:回滚不再按发送设备(浏览器)的时钟定位 / 文件快照(r217 起回退改走命令行原生的截断式续接)。
// 只依据 BRIEF 与 INTERFACE:通过页面(文案 / role / title / data-* 锚点)、页面发出的请求、会话记录文件、回退点文件、工作区文件、假命令行的输入日志观测。
// 页面时钟偏差用初始化脚本平移 Date.now() 与 new Date();后端与假命令行不受影响。
// r217 起的期望(接口 3.1、3.2):回退不再改写会话记录(原有字节原样留在文件里,只多命令行追加的行);「仅回退消息 / 回退消息和文件」成功后自动重发,这次发送以回退点续接
// (--resume-session-at / --resume-drops-turn),重发的提问行挂在回退点下;回到检查点成功后不重发,回退点文件留到下一次发送;失败时文件不动,页面显示新增的原因句。
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { seedSession, writeScenario, requestAbort, readFile, recordsOf, stdinLog, launchLog, uniqueTag, ISO, workspaceDir, readRewindPoint, rewindFile } from './helpers/fixtures.mjs';
import * as ui from './helpers/runtime.mjs';
import { SKEWS } from './helpers/runtime.mjs';

const FAST = { chunkCount: 3, chunkIntervalMs: 100, appendFile: null };
const SLOW = { chunkCount: 80, chunkIntervalMs: 500 };
const TITLE_TYPES = new Set(['custom-title', 'ai-title', 'tag']);
const isChat = (r) => r.method() === 'POST' && new URL(r.url()).pathname === '/api/chat';

/** 记录页面发出的 POST /api/chat 请求体与应答(状态 + JSON)。 */
function trackChat(page) {
  const rec = { bodies: [], responses: [] };
  page.on('request', (r) => { if (isChat(r)) { let b = null; try { b = JSON.parse(r.postData() || 'null'); } catch { /* 非 JSON */ } rec.bodies.push(b); } });
  page.on('response', async (res) => {
    if (!isChat(res.request())) return;
    let j = null; try { j = await res.json(); } catch { /* 无正文 */ }
    rec.responses.push({ status: res.status(), json: j });
  });
  return rec;
}
const userRowIdx = (text, content) => recordsOf(text).findIndex((r) => r && r.type === 'user' && r.message && r.message.content === content);
const hasUserRow = (ctx, content) => { try { return userRowIdx(readFile(ctx), content) >= 0; } catch { return false; } };
/** 内容为 content 的最后一条入队记录所在的行号(0 起);没有为 -1。 */
function enqueueIdx(text, content) {
  const ls = text.split('\n');
  let at = -1;
  ls.forEach((l, i) => { try { const o = JSON.parse(l); if (o.type === 'queue-operation' && o.operation === 'enqueue' && o.content === content) at = i; } catch { /* 跳过 */ } });
  return at;
}
const backupsOf = (ctx) => fs.readdirSync(path.dirname(ctx.file)).filter((f) => f.startsWith(`${ctx.sid}.jsonl.histbak-`));
const cardCount = (page, text) => ui.userCards(page).filter({ hasText: text }).count();

/** 每个用例一个全新工作区与会话 + 页面时钟偏差;收场让假命令行把遗留回合收尾。 */
function caseTest(title, fn, { skew = 0, scenario = FAST, seed } = {}) {
  test(title, async ({ page }) => {
    const ctx = seedSession(uniqueTag(), seed);
    try {
      await ui.setStallNever();
      writeScenario(scenario);
      await ui.installClockSkew(page, skew);
      await fn(page, ctx);
    } finally { requestAbort(ctx.workspaceName); }
  });
}
/** 点回退后等页面自动重发这条(接口 3.2):会话记录里出现编号不同于 oldUuid 的这条提问行;等到页面出现裁剪失败提示或超时即用例失败;再等 1.5 秒。 */
async function waitResent(page, ctx, text, oldUuid, ms = 40_000) {
  const end = Date.now() + ms;
  let resent = false;
  while (Date.now() < end) {
    resent = recordsOf(readFile(ctx)).some((r) => r && r.type === 'user' && r.message && r.message.content === text && r.uuid !== oldUuid);
    if (resent || (await ui.bodyText(page)).includes(ui.TRIM_FAILED)) break;
    await page.waitForTimeout(250);
  }
  expect(await ui.bodyText(page), '页面不应出现「会话记录裁剪失败」').not.toContain(ui.TRIM_FAILED);
  expect(resent, `「${text}」应被自动重发:会话记录里应出现编号不同于被回退那条的新提问行`).toBe(true);
  await page.waitForTimeout(1_500);
}
const userRowsOf = (text, content) => recordsOf(text).filter((r) => r && r.type === 'user' && r.message && r.message.content === content);
const argValue = (argv, name) => { const i = argv.indexOf(name); if (i >= 0) return argv[i + 1]; const eq = argv.find((a) => a.startsWith(`${name}=`)); return eq === undefined ? undefined : eq.slice(name.length + 1); };
/** 假命令行被以「回退点 fork + 要丢弃那一轮的提问编号 drops」续接启动过(drops 为 null 时只看没带 --resume-drops-turn)。 */
const restartedWith = (ctx, fork, drops) => launchLog(ctx.workspaceName).some((l) => argValue(l.argv, '--resume-session-at') === fork && (drops === null ? argValue(l.argv, '--resume-drops-turn') === undefined : argValue(l.argv, '--resume-drops-turn') === drops));
const NUMBERED = new Set(['user', 'assistant', 'system', 'attachment', 'progress']);
/** after 在 original 之后新增的行里,带编号的记录。 */
const numberedAfter = (after, original) => recordsOf(after.slice(original.length)).filter((r) => r && typeof r.uuid === 'string' && NUMBERED.has(r.type));
// P1:回合进行中「仅回退消息」(回退成功后自动重发这条),五种时钟偏差。
for (const sk of SKEWS) {
  caseTest(`P1 回合进行中仅回退第二条[${sk.name}]:会话记录原有字节原样保留(不再截断),自动重发第二条并以回退点续接,重发的提问行挂在回退点之下,界面上第二条只显示重发的这一条`, async (page, ctx) => {
    const p1 = `${ctx.marker} 第一轮`;
    const p2 = `${ctx.marker} 第二轮`;
    await ui.openCtxSession(page, ctx);
    await ui.sendMessage(page, p1);
    await ui.waitRoundDone(page, 1);
    writeScenario(SLOW);
    await ui.sendMessage(page, p2); // 第一轮刚结束就发,「慢 5 秒」在修复前能暴露问题
    await expect.poll(() => hasUserRow(ctx, p2), { message: '第二条应已被假命令行写进会话记录', timeout: 20_000 }).toBe(true);
    const original = readFile(ctx);
    const oldRow = userRowsOf(original, p2)[0];
    writeScenario(FAST); // 重发的那一轮快点结束
    await ui.pickRollbackItem(page, p2, ui.ROLLBACK_MESSAGE, { what: 'P1' });
    await waitResent(page, ctx, p2, oldRow.uuid);
    const got = readFile(ctx);
    expect(got.startsWith(original), `P1:点回退前的会话记录应原样留在文件开头(原有 ${original.length} 字节,实际共 ${got.length} 字节)`).toBe(true);
    const rows = userRowsOf(got, p2);
    expect(rows.length, 'P1:被回退的旧第二条留在原处(废弃分支),加上重发的一条,共两条提问行').toBe(2);
    const fresh = rows.find((r) => r.uuid !== oldRow.uuid);
    expect(fresh.parentUuid, 'P1:重发的提问行挂在回退点(第一轮的回复)之下').toBe(oldRow.parentUuid);
    expect(restartedWith(ctx, oldRow.parentUuid, oldRow.uuid), 'P1:重发应以续接参数冷启动:--resume-session-at=<回退点> 与 --resume-drops-turn=<被回退那一轮的提问编号>').toBe(true);
    expect(stdinLog(ctx.workspaceName).filter((e) => e.text === p2).length, 'P1:假命令行应共收到两次第二条(原发一次 + 回退后重发一次)').toBe(2);
    await expect.poll(() => fs.existsSync(rewindFile(ctx.sid)), { message: 'P1:重发这一轮结束后回退点文件应被删', timeout: 30_000 }).toBe(false);
    await expect.poll(() => cardCount(page, p2), { message: 'P1:界面上第二条只显示重发的这一条', timeout: 20_000 }).toBe(1);
  }, { skew: sk.ms });
}

// P2:回合进行中「编辑后重发」,五种时钟偏差。
for (const sk of SKEWS) {
  caseTest(`P2 回合进行中编辑后重发第二条[${sk.name}]:点菜单只回填(不回退、没有回退点);发送改后的文字时以回退点续接,改后的消息只交给命令行一次且编号等于重发请求里的 messageUuid,原第二条留在废弃分支上`, async (page, ctx) => {
    const p1 = `${ctx.marker} 第一轮`;
    const p2 = `${ctx.marker} 第二轮`;
    const p2b = `${ctx.marker} 改写重发`;
    const chat = trackChat(page);
    await ui.openCtxSession(page, ctx);
    await ui.sendMessage(page, p1);
    await ui.waitRoundDone(page, 1);
    writeScenario(SLOW);
    await ui.sendMessage(page, p2);
    await expect.poll(() => hasUserRow(ctx, p2), { message: '第二条应已被假命令行写进会话记录', timeout: 20_000 }).toBe(true);
    const original = readFile(ctx);
    const oldRow = userRowsOf(original, p2)[0];
    await ui.pickRollbackItem(page, p2, ui.ROLLBACK_EDIT, { what: 'P2' });
    const box = ui.composerBox(page).last();
    await expect(box, 'P2:「编辑后重发」应把原文放回输入框').toHaveValue(p2, { timeout: 20_000 });
    expect(readRewindPoint(ctx.sid), 'P2:只回填时不应写回退点').toBeNull();
    expect(readFile(ctx), 'P2:只回填时会话记录一个字节都不应变').toBe(original);
    writeScenario(FAST);
    const posted = chat.bodies.length;
    await box.fill(p2b);
    await box.press('Enter');
    await expect.poll(() => hasUserRow(ctx, p2b) || ui.bodyText(page).then((t) => t.includes(ui.TRIM_FAILED)), { message: '改后的消息应写进会话记录,或页面出现裁剪失败提示', timeout: 40_000 }).toBeTruthy();
    await page.waitForTimeout(1_500);
    const got = readFile(ctx);
    expect(await ui.bodyText(page), 'P2:页面不应出现「会话记录裁剪失败」').not.toContain(ui.TRIM_FAILED);
    expect(got.startsWith(original), 'P2:点回退前的会话记录(含第一轮与原第二条)应原样留在文件开头').toBe(true);
    expect(userRowsOf(got, p2).length, 'P2:原第二条的提问行仍在原处(废弃分支),没有被截掉').toBe(1);
    const resend = chat.bodies.slice(posted).filter((b) => b && b.prompt === p2b);
    expect(resend.length, 'P2:改后的文字应只发出一次 POST /api/chat').toBe(1);
    const origBody = chat.bodies.find((b) => b && b.prompt === p2);
    const row = userRowsOf(got, p2b)[0];
    expect(row && row.uuid, 'P2:改后消息的提问行编号应等于重发请求里的 messageUuid').toBe(resend[0].messageUuid);
    expect(row.parentUuid, 'P2:改后的提问行挂在回退点(第一轮的回复)之下').toBe(oldRow.parentUuid);
    expect(typeof resend[0].messageUuid, 'P2:重发请求应带 messageUuid').toBe('string');
    expect(resend[0].messageUuid, 'P2:重发的编号应与原第二条不同').not.toBe(origBody && origBody.messageUuid);
    expect(restartedWith(ctx, oldRow.parentUuid, oldRow.uuid), 'P2:发送改后的文字时应以回退点续接').toBe(true);
    expect(stdinLog(ctx.workspaceName).filter((e) => e.text === p2b).length, 'P2:假命令行应只收到一次改后的文字').toBe(1);
    await ui.openCtxSession(page, ctx);
    expect(await cardCount(page, p2), 'P2:重新载入后原第二条(废弃分支)不再显示').toBe(0);
    expect(await cardCount(page, p2b), 'P2:重新载入后改后的消息只显示一次').toBe(1);
  }, { skew: sk.ms });
}

// P3:回到修复后新存的检查点,五种时钟偏差。
for (const sk of SKEWS) {
  caseTest(`P3 连发三条后回到第二条的检查点[${sk.name}]:文件回到第二轮之前,会话记录不被改写(只多无编号行),回退点文件指向第二条,没有重发,界面上第二条及之后都不在`, async (page, ctx) => {
    const [m1, m2, m3] = [1, 2, 3].map((i) => `${ctx.marker} 第${i}条`);
    await ui.openCtxSession(page, ctx);
    for (const [i, m] of [m1, m2, m3].entries()) {
      await ui.sendMessage(page, m);
      await ui.waitRoundDone(page, i + 1);
    }
    await expect.poll(() => fs.readFileSync(ctx.note, 'utf8'), { message: '三轮之后 note.txt 应有三行追加', timeout: 10_000 }).toBe(`v0\nR:${m1}\nR:${m2}\nR:${m3}\n`);
    const original = readFile(ctx);
    const row2 = userRowsOf(original, m2)[0];
    const leaf = recordsOf(original).filter((r) => r && r.type === 'assistant').pop().uuid;
    const sent = stdinLog(ctx.workspaceName).length;
    const sha = await ui.restoreCheckpoint(page, m2);
    await expect(page.getByText(ui.successNotice(sha)).first(), `P3:应弹出「${ui.successNotice(sha)}」`).toBeVisible({ timeout: 25_000 });
    await expect.poll(() => fs.readFileSync(ctx.note, 'utf8'), { message: 'P3:note.txt 应回到第二轮之前(只剩第一轮追加的一行)', timeout: 10_000 }).toBe(`v0\nR:${m1}\n`);
    const got = readFile(ctx);
    expect(got.startsWith(original), 'P3:会话记录原有字节原样保留').toBe(true);
    expect(numberedAfter(got, original), 'P3:之后新增的行只允许是无编号记录').toEqual([]);
    expect(readRewindPoint(ctx.sid), 'P3:回退点文件').toMatchObject({ v: 1, sessionId: ctx.sid, projectHash: ctx.hash, targetUuid: row2.uuid, kind: 'turn', forkAtUuid: row2.parentUuid, dropsTurnUuid: null, leafUuid: leaf });
    await page.waitForTimeout(2_000);
    expect(stdinLog(ctx.workspaceName).length, 'P3:回到检查点成功后不重发').toBe(sent);
    expect(await cardCount(page, m1), 'P3:界面上第一条应仍在').toBe(1);
    expect(await cardCount(page, m2), 'P3:界面上不应还有第二条').toBe(0);
    expect(await cardCount(page, m3), 'P3:界面上不应还有第三条').toBe(0);
  }, { skew: sk.ms, scenario: { ...FAST, appendFile: 'note.txt' } });
}

// P4:已写进记录的消息「回退消息和文件」(第二、三条文字相同),五种时钟偏差。
for (const sk of SKEWS) {
  caseTest(`P4 重新载入后回退文字相同的第三条(消息和文件)[${sk.name}]:挑中第三条自己的快照,文件回到第三轮之前,自动重发并以第三条之前的回复为回退点,会话记录原有字节不变`, async (page, ctx) => {
    const m1 = `${ctx.marker} 第一条`;
    const dup = `${ctx.marker} 重复文字`;
    await ui.openCtxSession(page, ctx);
    for (const [i, m] of [m1, dup, dup].entries()) {
      await ui.sendMessage(page, m);
      await ui.waitRoundDone(page, i + 1);
    }
    await expect.poll(() => fs.readFileSync(ctx.note, 'utf8'), { message: '三轮之后 note.txt 应有三行追加', timeout: 10_000 }).toBe(`v0\nR:${m1}\nR:${dup}\nR:${dup}\n`);
    await ui.openCtxSession(page, ctx); // 重新载入:消息都换成会话记录里的编号
    await expect(ui.userCards(page).filter({ hasText: dup }), 'P4:重新载入后应有两条文字相同的消息').toHaveCount(2, { timeout: 20_000 });
    const original = readFile(ctx);
    const oldRow = userRowsOf(original, dup)[1];
    writeScenario(FAST); // 回退后重发的那一轮不再往 note.txt 追加,这样文件内容只反映「还原到了哪张快照」
    await ui.pickRollbackItem(page, dup, ui.ROLLBACK_BOTH, { what: 'P4' });
    await ui.confirmIfAsked(page);
    await waitResent(page, ctx, dup, oldRow.uuid);
    expect(fs.readFileSync(ctx.note, 'utf8'), 'P4:note.txt 应还原成第三条自己的快照(第三轮之前:含第二轮追加的一行)').toBe(`v0\nR:${m1}\nR:${dup}\n`);
    const got = readFile(ctx);
    expect(got.startsWith(original), 'P4:会话记录原有字节原样保留').toBe(true);
    const rows = userRowsOf(got, dup);
    expect(rows.length, 'P4:文字相同的提问行:第二条原样 + 被回退的第三条(废弃分支)+ 重发的一条').toBe(3);
    expect(rows[0].uuid, 'P4:第二条原样还在(会话记录里原有字节在开头,按文件顺序它是第一条文字相同的提问行)').toBe(userRowsOf(original, dup)[0].uuid);
    expect(rows[1].uuid, 'P4:被回退的第三条仍留在文件里(废弃分支),紧跟在原有字节之后的是它').toBe(oldRow.uuid);
    expect(rows[2].uuid, 'P4:最后一条应是重发的新一条').not.toBe(oldRow.uuid);
    expect(rows[2].parentUuid, 'P4:重发的提问行挂在被回退那一条原来的回退点之下').toBe(oldRow.parentUuid);
    expect(restartedWith(ctx, oldRow.parentUuid, oldRow.uuid), 'P4:重发以回退点续接').toBe(true);
    await ui.openCtxSession(page, ctx);
    await expect(ui.userCards(page).filter({ hasText: dup }), 'P4:重新载入后文字相同的消息应是两条(第二条 + 重发的第三条),废弃分支上的不再显示').toHaveCount(2, { timeout: 20_000 });
  }, { skew: sk.ms, scenario: { ...FAST, appendFile: 'note.txt' } });
}

// P5:发送前快照还没拍完就回退(只拦第一次 POST /api/checkpoints,延迟放行)。「仅回退消息」会在裁剪后把这条再发一次。
// 前提(锁定后修正):新发消息的气泡要等发送前快照返回才画出来,只有「本次页面加载里已回答过一次大目录询问(选保存)」的会话才会立即画出气泡、同时照常发快照请求,
// 所以用超阈值的大目录工作区(run.sh 注入 64 KB 阈值),先发一条并在询问里选「保存」、等这一轮跑完,再按原步骤拦快照、发 P5 这条、回退。
caseTest('P5 发送前快照还没拍完就回退新发的消息:无失败提示、没有新备份,原发的那一条始终没交给命令行(只有回退后重发的那一条),会话记录里只有一条', async (page, ctx) => {
  const p = `${ctx.marker} 快照未完成就回退`;
  const p0 = `${ctx.marker} 先回答询问`;
  await ui.openCtxSession(page, ctx);
  await ui.sendMessage(page, p0, { waitPost: false });
  await ui.answerSnapshotPromptSave(page);
  await ui.waitRoundDone(page, 1);
  let held = 0;
  let heldBody = null;
  await page.route(/\/api\/checkpoints$/, async (route) => {
    if (route.request().method() === 'POST') {
      held += 1;
      if (held === 1) { try { heldBody = JSON.parse(route.request().postData() || 'null'); } catch { /* 非 JSON */ } await new Promise((r) => setTimeout(r, 8_000)); }
    }
    await route.continue();
  });
  const before = readFile(ctx); // 基准挪到先发的那一条跑完之后:「原有的会话记录」= 回退前已经在记录里的全部内容(含先发的那一轮)
  const backups = backupsOf(ctx).length;
  await ui.sendMessage(page, p, { waitPost: false });
  await expect.poll(() => held, { message: 'P5 前提:被拦住的应是 P5 这条消息的发送前快照请求(第一次 POST /api/checkpoints)', timeout: 10_000 }).toBe(1);
  expect(heldBody && heldBody.promptPreview, 'P5 前提:被拦的快照请求应属于 P5 这条消息(提示文字预览)').toContain(p);
  expect(heldBody && heldBody.messageUuid, 'P5 前提:被拦的快照请求应带 messageUuid').toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  await ui.pickRollbackItem(page, p, ui.ROLLBACK_MESSAGE, { what: 'P5' });
  await page.waitForTimeout(3_000);
  expect(await ui.bodyText(page), 'P5:页面不应出现「会话记录裁剪失败」').not.toContain(ui.TRIM_FAILED);
  await page.waitForTimeout(12_000); // 被拦的快照请求放行之后再等
  expect(await ui.bodyText(page), 'P5:放行之后页面也不应出现「会话记录裁剪失败」').not.toContain(ui.TRIM_FAILED);
  expect(stdinLog(ctx.workspaceName).filter((e) => e.text === p).length, 'P5:假命令行只应收到回退后重发的那一条,原发的那条始终没收到').toBe(1);
  const got = readFile(ctx);
  expect(got.startsWith(before), 'P5:原有的会话记录应逐字保留').toBe(true);
  expect(userRowsOf(got, p).length, 'P5:会话记录里这条的提问行应只有一条').toBe(1);
  expect(got.split('\n').filter((l) => l.includes('"enqueue"') && l.includes(p)).length, 'P5:会话记录里这条的入队记录应只有一条').toBe(1);
  expect(backupsOf(ctx).length, 'P5:被回退的这条本来就不在记录里,不应产生新的备份').toBe(backups);
  expect(await cardCount(page, p), 'P5:界面上只应有重发的这一条').toBe(1);
}, { seed: { bigBytes: 200 * 1024 } });

// P6:POST /api/chat 已发出、后端还没收到时回退(只拦第一次)。「仅回退消息」会在裁剪后把这条再发一次(不拦)。
// 接口没有规定重发要不要等原请求返回,所以放行条件 = 看到第二次 POST /api/chat,或原请求被拦满 10 秒,先到者为准。
// 放行前把假命令行切到慢回合(20 段 × 500 毫秒):「重发先发出」时,原请求到达服务端时重发那一轮还在进行,覆盖「会话正忙时用已撤回的编号发送同样回 409 CHAT_MESSAGE_WITHDRAWN」。
caseTest('P6 发送请求已发出后端还没收到时回退:放行后被拦的那次应答 409 CHAT_MESSAGE_WITHDRAWN,无失败提示,命令行只收到回退后重发的那一条', async (page, ctx) => {
  const p = `${ctx.marker} 请求在途时回退`;
  await ui.openCtxSession(page, ctx);
  const chat = trackChat(page);
  let release; const gate = new Promise((r) => { release = r; });
  let n = 0;
  let heldAt = 0;
  await page.route(/\/api\/chat$/, async (route) => { if (route.request().method() === 'POST') { n += 1; if (n === 1) { heldAt = Date.now(); await gate; } } await route.continue(); });
  await ui.sendMessage(page, p);
  writeScenario({ chunkCount: 20, chunkIntervalMs: 500, appendFile: null }); // 慢回合:重发那一轮要持续约 10 秒
  await ui.pickRollbackItem(page, p, ui.ROLLBACK_MESSAGE, { what: 'P6' });
  await expect.poll(() => chat.bodies.length >= 2 || (heldAt > 0 && Date.now() - heldAt >= 10_000), { message: 'P6:应在看到第二次 POST /api/chat 或原请求被拦满 10 秒时放行', timeout: 30_000, intervals: [100] }).toBe(true);
  release();
  await expect.poll(() => chat.bodies.length, { message: 'P6:回退后应又发出一次 POST /api/chat(重发)', timeout: 30_000 }).toBeGreaterThanOrEqual(2);
  await expect.poll(() => stdinLog(ctx.workspaceName).filter((e) => e.text === p).length, { message: 'P6:重发应交给命令行', timeout: 20_000 }).toBe(1);
  expect(await ui.bodyText(page), 'P6:页面不应出现「会话记录裁剪失败」').not.toContain(ui.TRIM_FAILED);
  await expect.poll(() => chat.responses.filter((r) => r.status === 409).length, { message: 'P6:放行后被拦的那次应答 409', timeout: 20_000 }).toBe(1);
  const w = chat.responses.find((r) => r.status === 409);
  expect(w.json && w.json.code, 'P6:应答代码').toBe('CHAT_MESSAGE_WITHDRAWN');
  await page.waitForTimeout(3_000);
  expect(await ui.bodyText(page), 'P6:被拒之后页面也不应出现「会话记录裁剪失败」').not.toContain(ui.TRIM_FAILED);
  expect(stdinLog(ctx.workspaceName).filter((e) => e.text === p).length, 'P6:假命令行从头到尾只应收到一次这条(重发的)').toBe(1);
  expect(userRowsOf(readFile(ctx), p).length, 'P6:会话记录里这条的提问行应只有一条').toBe(1);
});

// P7:假命令行不认编号 → 它写下的提问行编号不是页面给的那个,预览为「本来就不在」(absent)。页面按 3.2 先停回合,假命令行被中断后正常退出(消息泵结束、没经过中止),
// 命令行始终没给这条消息结论;接口 3.1.3 第 4 步 e:无终态、所在进程的消息泵已结束、没经过中止 → 登记撤回 → 200,仅回退消息照常自动重发。
// (原意「命令行没给结论时不回退」的另一半 —— 进程还活着、撤回返回 false、1500ms 没有终态 → 409 SESSION_REWIND_UNCONFIRMED —— 页面入口到不了,改由 a-api.spec.mjs 的 A9 覆盖。)
caseTest('P7 命令行不认编号时回合进行中回退第二条:停回合后按「本来就不在」回退成功(无失败提示),会话记录原有字节不变、不写回退点、没有备份,第二条自动重发(换了新编号)', async (page, ctx) => {
  const p1 = `${ctx.marker} 第一轮`;
  const p2 = `${ctx.marker} 第二轮`;
  await ui.openCtxSession(page, ctx);
  await ui.sendMessage(page, p1);
  await ui.waitRoundDone(page, 1);
  writeScenario({ ...SLOW, ignoreUuid: true });
  await ui.sendMessage(page, p2);
  await expect.poll(() => hasUserRow(ctx, p2), { message: '第二条应已被假命令行写进会话记录', timeout: 20_000 }).toBe(true);
  const original = readFile(ctx); // 停止回合时命令行还会往后追加收尾记录,所以只断言原文仍是开头
  const firstUuid = stdinLog(ctx.workspaceName).find((e) => e.text === p2).uuid;
  writeScenario({ ...FAST, ignoreUuid: true }); // 重发的那一轮不必再慢
  await ui.pickRollbackItem(page, p2, ui.ROLLBACK_MESSAGE, { what: 'P7' });
  await expect.poll(() => stdinLog(ctx.workspaceName).filter((e) => e.text === p2).length, { message: 'P7:回退成功后第二条应被自动重发,命令行共收到两次', timeout: 40_000 }).toBe(2);
  await page.waitForTimeout(1_500);
  expect(await ui.bodyText(page), 'P7:页面不应出现「会话记录裁剪失败」').not.toContain(ui.TRIM_FAILED);
  expect(await ui.bodyText(page), 'P7:页面不应出现「命令行没有确认这次回退」').not.toContain(ui.REASON_NOT_FOUND);
  const sent = stdinLog(ctx.workspaceName).filter((e) => e.text === p2);
  expect(sent[1].uuid, 'P7:重发用的是新编号').not.toBe(firstUuid);
  const got = readFile(ctx);
  expect(got.startsWith(original), 'P7:点回退之前的会话记录(含第二条的入队记录与提问行)应逐字还在').toBe(true);
  expect(enqueueIdx(got, p2), 'P7:第二条的入队记录应仍在').toBeGreaterThan(0);
  expect(backupsOf(ctx).length, 'P7:不再有备份').toBe(0);
  expect(readRewindPoint(ctx.sid), 'P7:「本来就不在」不写回退点').toBeNull();
}, { scenario: { ...FAST, ignoreUuid: true } });

// P8:回到检查点,命令行不认编号 → 不回退,文件也不还原,弹接口 3.2 的失败句与原因句。
caseTest('P8 命令行不认编号时回到第二条的检查点:弹窗为「没有回到 checkpoint …：会话回退没有完成，文件与对话都保持原样。」加「原因：命令行没有确认这次回退，请稍后再试。」,会话记录不变、没有回退点', async (page, ctx) => {
  const p1 = `${ctx.marker} 第一轮`;
  const p2 = `${ctx.marker} 第二轮`;
  await ui.openCtxSession(page, ctx);
  await ui.sendMessage(page, p1);
  await ui.waitRoundDone(page, 1);
  await ui.sendMessage(page, p2);
  await ui.waitRoundDone(page, 2);
  const before = readFile(ctx);
  const sha = await ui.restoreCheckpoint(page, p2);
  await expect(page.locator('body'), `P8:应出现「${ui.failNotice(sha)}」`).toContainText(ui.failNotice(sha), { timeout: 40_000 });
  await expect(page.locator('body'), `P8:应出现「${ui.REASON_NOT_FOUND}」`).toContainText(ui.REASON_NOT_FOUND, { timeout: 5_000 });
  expect(await ui.bodyText(page), 'P8:失败时不应出现「已回到 checkpoint」').not.toContain('已回到 checkpoint');
  expect(readFile(ctx), 'P8:会话记录应逐字不变').toBe(before);
  expect(readRewindPoint(ctx.sid), 'P8:没有回退点').toBeNull();
}, { scenario: { ...FAST, ignoreUuid: true } });

// P9:回到检查点时这条本来就不在(POST /api/chat 被拦,快照已拍完)。
caseTest('P9 发第二条时拦住 POST /api/chat 后回到它的检查点:弹窗为「…会话记录里没有这条消息，记录保持原样」,放行后应答 409 CHAT_MESSAGE_WITHDRAWN 且命令行从没收到', async (page, ctx) => {
  const p1 = `${ctx.marker} 第一轮`;
  const p2 = `${ctx.marker} 被拦住的第二条`;
  await ui.openCtxSession(page, ctx);
  await ui.sendMessage(page, p1);
  await ui.waitRoundDone(page, 1);
  const chat = trackChat(page);
  let release; const gate = new Promise((r) => { release = r; });
  await page.route(/\/api\/chat$/, async (route) => { if (route.request().method() === 'POST') await gate; await route.continue(); });
  await ui.sendMessage(page, p2); // 发送前快照已拍完才会发出这次 POST
  const before = readFile(ctx);
  const sha = await ui.restoreCheckpoint(page, p2);
  await expect(page.locator('body'), `P9:应出现「${ui.absentNotice(sha)}」`).toContainText(ui.absentNotice(sha), { timeout: 25_000 });
  expect(readFile(ctx), 'P9:会话记录应逐字不变').toBe(before);
  release();
  await expect.poll(() => chat.responses.length, { message: 'P9:放行后应收到 /api/chat 的应答', timeout: 20_000 }).toBeGreaterThan(0);
  expect(chat.responses[chat.responses.length - 1].status, 'P9:应答状态').toBe(409);
  expect(chat.responses[chat.responses.length - 1].json && chat.responses[chat.responses.length - 1].json.code, 'P9:应答代码').toBe('CHAT_MESSAGE_WITHDRAWN');
  await page.waitForTimeout(3_000);
  expect(stdinLog(ctx.workspaceName).filter((e) => e.text === p2), 'P9:假命令行从没收到这条').toEqual([]);
});

// P10:旧检查点(不带 messageUuid)按时间锚点(fromTimestamp)回退:不再截断会话记录,改为写回退点文件。
test('P10 旧检查点(只有发送设备时间)回到它:按「时间不早于条目时间的第一条提问」定位,会话记录不被改写,回退点文件指向它之前的那条记录,界面上它及之后都不在', async ({ page }) => {
  const now = Date.now();
  const at = (minAgo, sec = 0) => new Date(now - minAgo * 60_000 + sec * 1000).toISOString();
  const [u1, a1, u2, a2] = [0, 1, 2, 3].map(() => crypto.randomUUID());
  const ctx = seedSession(uniqueTag(), (c) => [
    { type: 'summary', summary: `${c.marker} 夹具会话`, leafUuid: a2 },
    c.mk.user(c.u0, null, `${c.marker} 历史第 1 条`, at(60)),
    c.mk.asst(c.a0, c.u0, 'R216 历史回复。', at(60, 1)),
    c.mk.user(u1, c.a0, `${c.marker} 旧条目之后的第一条`, at(30)),
    c.mk.asst(a1, u1, '回复一', at(30, 1)),
    c.mk.user(u2, a1, `${c.marker} 再后一条`, at(10)),
    c.mk.asst(a2, u2, '回复二', at(10, 1)),
  ]);
  try {
    const label = `R216 旧条目 ${ctx.tag}`;
    const stamp = now - 30 * 60_000 - 1_000; // 比 u1 早 1 秒:按时间应从 u1 起
    const r = await ui.api('POST', '/api/checkpoints', { sessionId: ctx.sid, cwd: ctx.workspace, label: `before: ${label}`, promptPreview: label, messageTimestamp: stamp, clientMessageId: `old-${ctx.tag}` });
    expect(r.status, `P10 夹具:建旧检查点应成功(${r.text.slice(0, 160)})`).toBe(200);
    const original = readFile(ctx);
    await ui.openCtxSession(page, ctx);
    const sha = await ui.restoreCheckpoint(page, label);
    await expect(page.getByText(ui.successNotice(sha)).first(), `P10:应弹出「${ui.successNotice(sha)}」`).toBeVisible({ timeout: 25_000 });
    const got = readFile(ctx);
    expect(got.startsWith(original), 'P10:会话记录原有字节原样保留').toBe(true);
    expect(numberedAfter(got, original), 'P10:之后新增的行只允许是无编号记录').toEqual([]);
    expect(readRewindPoint(ctx.sid), 'P10:回退点文件').toMatchObject({ v: 1, sessionId: ctx.sid, projectHash: ctx.hash, kind: 'turn', forkAtUuid: ctx.a0, dropsTurnUuid: null, leafUuid: a2 });
    expect(await cardCount(page, `${ctx.marker} 历史第 1 条`), 'P10:界面上第一条历史应仍在').toBe(1);
    expect(await cardCount(page, '旧条目之后的第一条'), 'P10:界面上被回退的第一条不应还在').toBe(0);
    expect(await cardCount(page, '再后一条'), 'P10:界面上再后面的一条也不应还在').toBe(0);
  } finally { requestAbort(ctx.workspaceName); }
});
