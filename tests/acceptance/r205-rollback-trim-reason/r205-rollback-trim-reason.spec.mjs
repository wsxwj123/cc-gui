// r205-rollback-trim-reason 黑盒验收:回滚失败时黄字提示带上原因;后端对失败的历史操作往标准错误输出写一行 [history-op]。
// 只依据接口文件的行为清单 1–4;只通过页面(悬停用户消息 →「回滚 / 重新编辑」→「仅回退消息」、黄字提示)、会话记录文件、后端 stdout / stderr 文件观测。
// 后端关了目录监听,用例改会话记录文件后页面不会自动刷新。会话夹具见 helpers/fixtures.mjs(全部在后端启动前写好)。
// r217 起回退改走命令行原生的截断式续接(接口 3.1、3.2):回退成功 = 会话记录原样保留、记下回退点、页面自动重发这条(以回退点续接,重发的提问行挂在回退点之下);
// 失败原因句换成接口 3.2 新增的六句之一(R1 / R3a 用「页面没显示的新内容」触发 SESSION_VIEW_STALE)。
import { test, expect } from '@playwright/test';
import { CASES, appendUserLine, readTranscript } from './helpers/fixtures.mjs';
import {
  openCaseSession, rollbackOnly, waitTrimFailedNotice, bodyText, markServerOutput, stderrSince, historyOpLinesSince, TRIM_FAILED,
} from './helpers/runtime.mjs';

const REASON_VIEW_STALE = '原因：会话里有页面还没显示的新内容，请重新打开这个会话后再回退。';

const rowsOf = (c, text) => readTranscript(c).split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((r) => r && r.type === 'user' && r.message && r.message.content === text);

/** tool 形态里那条带 tool_use 的助手回复(ATOOL)的记录,和它之前的那条记录的编号(提问 UASK)。 */
const toolUseRowOf = (c) => readTranscript(c).split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((r) => r.type === 'assistant' && JSON.stringify(r.message.content).includes(`toolu_r205_${c.tag}`));

/** 回退生效:会话记录里被回退的那条原样还在(不再删),自动重发的一条(新编号)挂在回退点之下。没生效时在报错里写明页面上是不是出现了裁剪失败提示,以及后端自 mark 起写的 [history-op] 行(失败码在那里)。
 *  回退点默认是被回退那条的上一条记录(普通形态);tool 形态按接口 3.0.4 第 ④ 条「往前多退一步」,调用方传入新回退点(那条带 tool_use 的回复之前的那条记录)。 */
async function expectRolledBack(page, c, label, mark, expectedForkUuid) {
  try {
    await expect.poll(() => rowsOf(c, c.targetText).length, { message: `${label}:回退成功后页面应自动重发这条,会话记录里应有原来的一条加重发的一条`, timeout: 40_000 }).toBe(2);
  } catch (e) {
    const t = await bodyText(page).catch(() => '');
    throw new Error(`${label}:回退没有生效。页面${t.includes(TRIM_FAILED) ? `出现了「${TRIM_FAILED}」` : '当前没有失败提示(提示可能已消失)'};后端 [history-op] 行:${historyOpLinesSince(mark).join(' | ') || '无'}。${e.message}`);
  }
  const [oldRow, fresh] = rowsOf(c, c.targetText);
  expect(fresh.uuid, `${label}:重发的是新编号`).not.toBe(oldRow.uuid);
  const forkUuid = expectedForkUuid === undefined ? oldRow.parentUuid : expectedForkUuid;
  expect(fresh.parentUuid, `${label}:重发的提问行挂在回退点之下(默认是被回退那条的上一条记录;夹在工具调用中间时是那条带 tool_use 的回复之前的那条记录)`).toBe(forkUuid);
}

/** 在后端 stderr(自 mark 起)里找以 `[history-op] trim sid=<前 8 位>` 开头的行;等不到返回 null。 */
async function waitTrimLine(page, mark, sid8, timeoutMs = 15_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const hit = stderrSince(mark).split('\n').find((l) => l.startsWith(`[history-op] trim sid=${sid8}`));
    if (hit) return hit;
    if (Date.now() >= end) return null;
    await page.waitForTimeout(200);
  }
}

test('R1 页面加载后会话记录里又多了一条页面没显示的用户消息:点回退 → 黄字写「原因：会话里有页面还没显示的新内容，请重新打开这个会话后再回退。」,会话记录文件不变、不重发', async ({ page }) => {
  const c = CASES.c1;
  await openCaseSession(page, c);
  appendUserLine(c, `${c.marker} 页面加载之后才写进来的消息`);
  const before = readTranscript(c);
  await rollbackOnly(page, c.targetText);
  const text = await waitTrimFailedNotice(page);
  expect(text, `R1:黄字应含「${REASON_VIEW_STALE}」`).toContain(REASON_VIEW_STALE);
  expect(readTranscript(c), 'R1:会话记录文件内容应与点回退之前完全相同').toBe(before);
  expect(rowsOf(c, c.targetText).length, 'R1:失败后原定的重发没有发出').toBe(1);
});

test('R2 用户消息夹在 tool_use 与它的 tool_result 之间:点回退 → 回退成功,记录文件原样保留(含那条 tool_use),回退点往前多退一步,自动重发的新提问挂在那条 tool_use 回复之前的那条记录之下(不挂在 tool_use 之下),页面不出现「会话记录裁剪失败」', async ({ page }) => {
  const c = CASES.c2;
  await openCaseSession(page, c);
  const before = readTranscript(c);
  const toolUseRow = toolUseRowOf(c);
  const mark = markServerOutput();
  await rollbackOnly(page, c.targetText);
  await expectRolledBack(page, c, 'R2', mark, toolUseRow.parentUuid);
  expect(readTranscript(c).startsWith(before), 'R2:点回退之前的会话记录(含被回退的那条与没有结果的 tool_use)应原样留在文件开头').toBe(true);
  expect(rowsOf(c, c.targetText)[1].parentUuid, 'R2:重发的提问行挂在那条带 tool_use 的回复之前的那条记录之下(整条回复连同没完成的工具调用一起丢弃)').toBe(toolUseRow.parentUuid);
  expect(rowsOf(c, c.targetText)[1].parentUuid, 'R2:重发的提问行不挂在那条 tool_use 之下').not.toBe(toolUseRow.uuid);
  await page.waitForTimeout(2_500);
  expect(await bodyText(page), `R2:回退成功,页面不应出现「${TRIM_FAILED}」`).not.toContain(TRIM_FAILED);
});

test('R3a 第 1 条的失败(页面没显示的新内容)之后:后端 stderr 有一行 [history-op] trim sid=<前 8 位> stage=… code=… status=…,且不含消息原文', async ({ page }) => {
  const c = CASES.c3a;
  const sid8 = c.sid.slice(0, 8);
  await openCaseSession(page, c);
  appendUserLine(c, `${c.marker} 页面加载之后才写进来的消息`);
  const mark = markServerOutput();
  await rollbackOnly(page, c.targetText);
  await waitTrimFailedNotice(page);
  const line = await waitTrimLine(page, mark, sid8);
  expect(line, `R3a:后端 stderr 里应有以「[history-op] trim sid=${sid8}」开头的行`).not.toBeNull();
  expect(line, 'R3a:这一行应整行符合 [history-op] trim sid=<8位> stage=<preview|submit> code=<代码> status=<状态码>').toMatch(
    new RegExp(`^\\[history-op\\] trim sid=${sid8} stage=(preview|submit) code=\\S+ status=\\d{3}$`),
  );
  expect(line, 'R3a:这一行不应含那条消息的原文').not.toContain(c.targetText);
  expect(line, 'R3a:这一行不应含会话标记').not.toContain(c.marker);
});

test('R3b 【反向】同形态(用户消息夹在 tool_use 与 tool_result 之间)回退成功后:自点回退起后端输出里没有 [history-op] 行', async ({ page }) => {
  const c = CASES.c3b;
  await openCaseSession(page, c);
  const mark = markServerOutput();
  await rollbackOnly(page, c.targetText);
  await expectRolledBack(page, c, 'R3b', mark, toolUseRowOf(c).parentUuid);
  await page.waitForTimeout(2_500);
  expect(historyOpLinesSince(mark), 'R3b:回退成功,后端输出里不应有 [history-op] 行').toEqual([]);
});

test('R4 【反向】回合没在跑、正常回退一条消息:回退成功(自动重发,会话记录原样保留),页面不出现「会话记录裁剪失败」,后端输出里没有 [history-op] 行', async ({ page }) => {
  const c = CASES.c4;
  await openCaseSession(page, c);
  const mark = markServerOutput();
  await rollbackOnly(page, c.targetText);
  await expectRolledBack(page, c, 'R4', mark);
  await page.waitForTimeout(2_500);
  expect(await bodyText(page), `R4:回退成功,页面不应出现「${TRIM_FAILED}」`).not.toContain(TRIM_FAILED);
  expect(historyOpLinesSince(mark), 'R4:回退成功,后端输出里不应有 [history-op] 行').toEqual([]);
});
