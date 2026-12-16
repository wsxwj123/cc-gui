// r244-subagent-parity 黑盒验收:子代理页面的消息区要与主会话页面用同一种样式显示同一类内容。
// 只依据接口文件(.devflow/r244-subagent-parity-接口.md)的行为清单与错误契约;只通过页面观测(文案 / 挂点 / title)。
// 对比类用例:同一份事件既铺成「子代理转写」也铺成「孪生主会话」,两边各打开一次,逐项比对看得见的结果。
// 编号 = 接口文件行为清单编号:L1~L11、L14;E = 错误契约(没有用量记录)。清单 12(聊天模式)、13(工作流内助手)、15(生成式界面)本套件没写,原因见交付报告。
import { test, expect } from '@playwright/test';
import { seedWorkspace, seedStatic, writeScenario } from './helpers/fixtures.mjs';
import { USAGE_A, USAGE_B, PNG_B64, OPEN_VIEW_TITLE } from './helpers/transcripts.mjs';
import {
  openApp, reloadApp, openWorkspaceGroup, openNewSession, sendText, stopBtn, messageList, expandGroup, openSubagentView, uniqueTag, norm,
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

// ───────────────────────── 打开页面 ─────────────────────────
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
/** 打开孪生主会话,返回消息区定位器。lastText = 这份内容最后一段回复里的标记文字。 */
async function openTwin(page, ctx, lastText) {
  await clickMarker(page, ctx.twin.marker);
  const list = messageList(page).first();
  await expect(list, '孪生主会话的末尾回复应显示').toContainText(lastText, { timeout: 30_000 });
  return list;
}
/** 打开派出子代理的主会话,展开折叠组,点开子代理页,返回子代理页定位器。 */
async function openSub(page, ctx, lastText) {
  await clickMarker(page, ctx.seed.marker);
  await expect(messageList(page).first(), '主会话的末尾回复应显示').toContainText(ctx.doneText, { timeout: 30_000 });
  await expandGroup(page);
  const view = await openSubagentView(page);
  await expect(view, '子代理页里应有子代理的回复').toContainText(lastText, { timeout: 30_000 });
  return view;
}
async function expandAll(scope) {
  for (let round = 0; round < 3; round += 1) {
    const heads = scope.locator('[data-work-group-head]');
    for (let i = 0; i < await heads.count(); i += 1) {
      const h = heads.nth(i);
      if ((await h.getAttribute('aria-expanded')) !== 'true') await h.click().catch(() => {});
    }
    await scope.page().waitForTimeout(250);
  }
}
async function expandCards(scope) {
  const heads = scope.locator('[data-tool-card-head]');
  for (let i = 0; i < await heads.count(); i += 1) {
    const h = heads.nth(i);
    if ((await h.getAttribute('aria-expanded')) !== 'true') await h.click().catch(() => {});
  }
}

// ───────────────────────── 读数 ─────────────────────────
/** 范围里所有消息气泡(主会话的 [data-turn-role]),按页面顺序;去掉委派提示那一条用户消息。 */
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
const cleanUser = (t) => t.replace(TIME_RE, '').replace(/你|分叉|复制|编辑|回滚|重新/g, '').replace(/\s+/g, ' ').trim();

/** 范围里所有用量行:输入 / 输出 数字与整轮命中率。 */
async function usageLines(scope) {
  return await scope.evaluate((root) => [...root.querySelectorAll('[data-cgui="usage-line"]')].map((el) => {
    const t = (el.innerText || '').replace(/\s+/g, ' ');
    const hit = (el.getAttribute('title') || '').match(/整轮命中率\s*([\d.]+%)/);
    return { input: (t.match(/输入\s*([\d,]+)/) || [])[1] || null, output: (t.match(/输出\s*([\d,]+)/) || [])[1] || null, hit: hit ? hit[1] : null, hasMoney: /[$¥]\s?\d/.test(t) };
  }));
}

// ───────────────────────── 夹具内容 ─────────────────────────
const RICH = '段一 **加粗R244B** 与 R244 多段\n\n段二 含 `行内R244` 与 [R244链接](https://example.com/r244)\n\n```js\nconsole.log("R244CODE");\n```';
const BASH_USE = { type: 'tool_use', id: 'toolu_r244_bash1', name: 'Bash', input: { command: 'echo R244OUT && ls R244DIR', description: '列目录R244' } };
const BASH_RES = { tr: [{ id: 'toolu_r244_bash1', content: 'R244OUT\nR244-file-a\nR244-file-b', result: { stdout: 'R244OUT\nR244-file-a\nR244-file-b', stderr: '', interrupted: false } }] };
/** 两个回合(中间被续派了一条「请继续做事」),第一回合有两次 API 调用并含一次 Bash。 */
const mainEvents = () => [
  { u: PROMPT, t: 0 },
  { a: [{ type: 'text', text: RICH }, BASH_USE], usage: USAGE_A, t: 10 },
  { ...BASH_RES, t: 12 },
  { a: [{ type: 'text', text: 'R244-TURN1 结束' }], usage: USAGE_A, t: 20 },
  { u: '请继续做事', t: 420 },
  { a: [{ type: 'text', text: 'R244-TURN2 结束' }], usage: USAGE_B, t: 430 },
];

// ───────────────────────── L1 ─────────────────────────
test('L1 子代理回复有多段文字:按 Markdown 渲染(加粗 / 行内代码 / 可点链接 / 带复制按钮的代码块),样式与主会话回复一致', async ({ page }) => {
  const ctx = seedStatic(uniqueTag('t'), { events: mainEvents(), twin: true });
  await openWorkspace(page, ctx);
  const twin = await openTwin(page, ctx, 'R244-TURN2');
  const style = (scope) => scope.evaluate((root) => {
    const md = [...root.querySelectorAll('.markdown-content')].find((m) => m.innerText.includes('R244 多段'));
    if (!md) return null;
    const cs = (e) => { const s = getComputedStyle(e); return { fontSize: s.fontSize, lineHeight: s.lineHeight, fontFamily: s.fontFamily, color: s.color }; };
    const p = md.querySelector('p');
    const a = md.querySelector('a');
    return {
      tags: [...md.children].map((c) => c.tagName), strong: md.querySelectorAll('strong').length, inlineCode: md.querySelectorAll('p code').length,
      href: a ? a.getAttribute('href') : null, pClass: p ? p.className : null, aClass: a ? a.className : null,
      pre: md.querySelectorAll('pre[data-code-block]').length, preCopy: [...md.querySelectorAll('pre[data-code-block] button')].map((b) => b.innerText.trim()),
      pStyle: p ? cs(p) : null, aStyle: a ? cs(a) : null,
    };
  });
  const twinStyle = await style(twin);
  expect(twinStyle, 'L1 孪生主会话里应有这段 Markdown(夹具自检)').not.toBeNull();
  const view = await openSub(page, ctx, 'R244-TURN2');
  const subStyle = await style(view);
  expect(subStyle, 'L1 子代理页里应有这段多段文字').not.toBeNull();
  soft(subStyle.strong, 'L1 加粗应渲染成 <strong>').toBe(1);
  soft(subStyle.inlineCode, 'L1 行内代码应渲染成 <code>').toBe(1);
  soft(subStyle.href, 'L1 链接应是可点的 <a href>').toBe('https://example.com/r244');
  soft(subStyle.pre, 'L1 代码块应有 1 个').toBe(1);
  soft(subStyle.preCopy, 'L1 代码块上应有文字为「复制」的按钮').toEqual(['复制']);
  soft(subStyle.tags, 'L1 段落结构(段落、段落、代码块)应与主会话一致').toEqual(twinStyle.tags);
  soft(subStyle.pClass, 'L1 段落样式类应与主会话一致').toBe(twinStyle.pClass);
  soft(subStyle.aClass, 'L1 链接样式类应与主会话一致').toBe(twinStyle.aClass);
  soft(subStyle.pStyle, 'L1 段落的字号 / 行高 / 字体 / 颜色应与主会话一致').toEqual(twinStyle.pStyle);
  soft(subStyle.aStyle, 'L1 链接的字号 / 行高 / 字体 / 颜色应与主会话一致').toEqual(twinStyle.aStyle);
  const turnsWithMd = await view.locator('[data-turn-role="turn"] .markdown-content').count();
  soft(turnsWithMd, 'L1 这些文字应在回复气泡([data-turn-role="turn"])里,与主会话回复同一种容器').toBeGreaterThan(0);
});

// ───────────────────────── L2 ─────────────────────────
test('L2 子代理回复由两个回合组成:显示两个分开的回复气泡,各有自己的时间,与主会话的多回合一致', async ({ page }) => {
  const ctx = seedStatic(uniqueTag('t'), { events: mainEvents(), twin: true });
  await openWorkspace(page, ctx);
  const twinTurns = (await bubbles(await openTwin(page, ctx, 'R244-TURN2'))).filter((b) => b.role === 'turn');
  expect(twinTurns.length, 'L2 孪生主会话应是 2 个回复气泡(夹具自检)').toBe(2);
  const view = await openSub(page, ctx, 'R244-TURN2');
  const turns = (await bubbles(view)).filter((b) => b.role === 'turn');
  expect(turns.length, `L2 子代理页应有 2 个回复气泡;实际 ${JSON.stringify(turns.map((b) => b.text.slice(0, 60)))}`).toBe(2);
  soft(turns[0].text, 'L2 第一个气泡含第一回合文字').toContain('R244-TURN1');
  soft(turns[0].text, 'L2 第一个气泡不含第二回合文字').not.toContain('R244-TURN2');
  soft(turns[1].text, 'L2 第二个气泡含第二回合文字').toContain('R244-TURN2');
  soft(turns[1].text, 'L2 第二个气泡不含第一回合文字').not.toContain('R244-TURN1');
  soft(turns[0].time, 'L2 第一个气泡有时间').toMatch(TIME_RE);
  soft(turns[1].time, 'L2 第二个气泡有时间').toMatch(TIME_RE);
  soft(turns[1].time, 'L2 两个回合相隔 7 分钟,时间应不同').not.toBe(turns[0].time);
  soft(turns.map((b) => b.time), 'L2 两个气泡的时间应与主会话同一份内容显示的时间一致').toEqual(twinTurns.map((b) => b.time));
});

// ───────────────────────── L3 ─────────────────────────
test('L3 每个子代理回复气泡右上有时间与「复制」按钮,与主会话回复同位置同样有', async ({ page }) => {
  const ctx = seedStatic(uniqueTag('t'), { events: mainEvents(), twin: true });
  await openWorkspace(page, ctx);
  const twinTurns = (await bubbles(await openTwin(page, ctx, 'R244-TURN2'))).filter((b) => b.role === 'turn');
  expect(twinTurns.map((b) => [b.copyCount, b.copyTopRight]), 'L3 孪生主会话每个回复气泡有 1 个复制按钮且在右上(夹具自检)').toEqual([[1, true], [1, true]]);
  const view = await openSub(page, ctx, 'R244-TURN2');
  const turns = (await bubbles(view)).filter((b) => b.role === 'turn');
  expect(turns.length, 'L3 子代理页应有 2 个回复气泡').toBe(2);
  for (const [i, b] of turns.entries()) {
    soft(b.time, `L3 第 ${i + 1} 个气泡应有时间`).toMatch(TIME_RE);
    soft(b.copyCount, `L3 第 ${i + 1} 个气泡应恰有 1 个「复制」按钮(不含代码块上的)`).toBe(1);
    soft(b.copyTopRight, `L3 第 ${i + 1} 个气泡的复制按钮应在气泡右上(高于正文、在右半边)`).toBe(true);
  }
});

// ───────────────────────── L4 ─────────────────────────
test('L4 子代理回合有用量记录:气泡下方显示「输入 / 输出」与整轮命中率,不显示金额;与主会话同一份内容的数字一致', async ({ page }) => {
  const ctx = seedStatic(uniqueTag('t'), { events: mainEvents(), twin: true });
  await openWorkspace(page, ctx);
  const twinUsage = await usageLines(await openTwin(page, ctx, 'R244-TURN2'));
  expect(twinUsage, 'L4 孪生主会话的用量行(夹具自检:两轮累计)').toEqual([
    { input: '2,400', output: '680', hit: '88.0%', hasMoney: false },
    { input: '700', output: '90', hit: '86.0%', hasMoney: false },
  ]);
  const view = await openSub(page, ctx, 'R244-TURN2');
  const usage = await usageLines(view);
  expect(usage.map(({ input, output, hit }) => ({ input, output, hit })), 'L4 子代理页每个回合一行用量:输入 / 输出 / 整轮命中率').toEqual([
    { input: '2,400', output: '680', hit: '88.0%' },
    { input: '700', output: '90', hit: '86.0%' },
  ]);
  soft(usage.some((u) => u.hasMoney), 'L4 后台子代理不显示金额').toBe(false);
  const firstTurn = view.locator('[data-turn-role="turn"]').first();
  const usageBox = await view.locator('[data-cgui="usage-line"]').first().boundingBox();
  const turnBox = await firstTurn.boundingBox();
  soft(usageBox && turnBox ? usageBox.y >= turnBox.y + turnBox.height * 0.5 : false, 'L4 用量行应在第一个回复气泡的下方').toBe(true);
});

// ───────────────────────── E(错误契约) ─────────────────────────
test('E 子代理转写里没有用量记录(第三方 provider):回复照常显示,该回合不显示用量行,也没有错误提示', async ({ page }) => {
  const events = [{ u: PROMPT, t: 0 }, { a: [{ type: 'text', text: 'R244-NOUSAGE 回复' }], usage: null, t: 10 }];
  const ctx = seedStatic(uniqueTag('t'), { events, twin: true });
  await openWorkspace(page, ctx);
  const twin = await openTwin(page, ctx, 'R244-NOUSAGE');
  expect(await twin.locator('[data-cgui="usage-line"]').count(), 'E 孪生主会话没有用量记录时也没有用量行(夹具自检)').toBe(0);
  const view = await openSub(page, ctx, 'R244-NOUSAGE');
  await page.waitForTimeout(1500);
  expect(await view.locator('[data-cgui="usage-line"]').count(), 'E 子代理页不应有用量行').toBe(0);
  const text = norm(await view.innerText());
  expect(text, 'E 不应出现「加载失败」').not.toContain('加载失败');
  expect(text, 'E 不应出现「加载超时」').not.toContain('加载超时');
  expect(text, 'E 不应出现「数据已不可用」').not.toContain('已不可用');
  const turns = (await bubbles(view)).filter((b) => b.role === 'turn');
  soft(turns.length, 'E 回复应显示成 1 个回复气泡').toBe(1);
});

// ───────────────────────── L5 ─────────────────────────
test('L5 子代理被续派了「请继续做事」:两段回复之间有一个用户气泡,正文只有这句中文,整页看不到英文模板句', async ({ page }) => {
  // 续派消息按命令行 2.1.341 的真实落盘形态:isMeta + origin.kind=coordinator + 英文模板句包着原文(见接口文件「补充事实」)。
  const events = mainEvents().map((e) => (e.u === '请继续做事' ? { coord: '请继续做事', t: e.t } : e));
  const ctx = seedStatic(uniqueTag('t'), { events, twin: true });
  await openWorkspace(page, ctx);
  const twinB = await bubbles(await openTwin(page, ctx, 'R244-TURN2'));
  expect(twinB.map((b) => b.role), 'L5 孪生主会话的气泡顺序(夹具自检)').toEqual(['turn', 'user', 'turn']);
  const view = await openSub(page, ctx, 'R244-TURN2');
  const b = await bubbles(view);
  expect(b.map((x) => x.role), `L5 子代理页的气泡顺序应是 回复 / 用户 / 回复;实际 ${JSON.stringify(b.map((x) => [x.role, x.text.slice(0, 40)]))}`).toEqual(['turn', 'user', 'turn']);
  const userText = cleanUser(b[1].text);
  soft(userText, 'L5 用户气泡正文只有「请继续做事」').toBe('请继续做事');
  soft(userText, 'L5 用户气泡里不应有英文模板句').not.toMatch(/[A-Za-z]{3,}/);
  const pageText = norm(await page.locator('body').innerText());
  for (const sentence of ['The coordinator sent a message while you were working', 'Address this before completing your current task']) {
    soft(pageText, `L5 整页不应出现英文模板句「${sentence}」`).not.toContain(sentence);
  }
  soft(pageText, 'L5 整页不应出现模板句里的 coordinator 字样').not.toMatch(/coordinator/i);
  soft(userText, 'L5 与主会话里同一句用户消息显示一致').toBe(cleanUser(twinB[1].text));
  soft(b[0].text, 'L5 用户气泡之前是第一回合回复').toContain('R244-TURN1');
  soft(b[2].text, 'L5 用户气泡之后是第二回合回复').toContain('R244-TURN2');
});

// ───────────────────────── L6 ─────────────────────────
test('L6 子代理转写里有第一条以外的多条普通用户消息:按顺序显示成用户气泡,一条不丢', async ({ page }) => {
  const events = [
    { u: PROMPT, t: 0 },
    { a: [{ type: 'text', text: 'R244-A1 回复一' }], usage: USAGE_B, t: 10 },
    { u: 'R244-USER-ONE 第二条消息', t: 100 },
    { a: [{ type: 'text', text: 'R244-A2 回复二' }], usage: USAGE_B, t: 110 },
    { u: 'R244-USER-TWO 第三条消息', t: 200 },
    { a: [{ type: 'text', text: 'R244-A3 回复三' }], usage: USAGE_B, t: 210 },
  ];
  const ctx = seedStatic(uniqueTag('t'), { events });
  await openWorkspace(page, ctx);
  const view = await openSub(page, ctx, 'R244-A3');
  const b = await bubbles(view);
  const seq = b.map((x) => x.text.match(/R244-(A1|A2|A3|USER-ONE|USER-TWO)/)?.[0] ?? `?${x.role}`);
  expect(seq, `L6 子代理页的气泡顺序;实际 ${JSON.stringify(b.map((x) => [x.role, x.text.slice(0, 40)]))}`).toEqual(['R244-A1', 'R244-USER-ONE', 'R244-A2', 'R244-USER-TWO', 'R244-A3']);
  soft(b.map((x) => x.role), 'L6 角色顺序').toEqual(['turn', 'user', 'turn', 'user', 'turn']);
});

// ───────────────────────── L7 ─────────────────────────
test('L7 子代理调用了 Bash:工具卡显示命令与输出,展开内容、复制按钮个数与完成状态与主会话的 Bash 卡一致', async ({ page }) => {
  const events = [
    { u: PROMPT, t: 0 },
    { a: [{ type: 'text', text: 'R244-BASH-LEAD 先跑命令' }, BASH_USE], usage: USAGE_A, t: 10 },
    { ...BASH_RES, t: 12 },
    { a: [{ type: 'text', text: 'R244-BASH-DONE 完成' }], usage: USAGE_A, t: 20 },
  ];
  const ctx = seedStatic(uniqueTag('t'), { events, twin: true });
  await openWorkspace(page, ctx);
  const read = async (scope) => {
    await expandAll(scope);
    const card = scope.locator('[data-tool-card][data-tool-name="Bash"]');
    await expect(card, 'L7 范围内应恰有 1 张 Bash 卡').toHaveCount(1, { timeout: 15_000 });
    await expandCards(scope);
    const first = card.first();
    return {
      text: norm(await first.innerText()),
      copies: await first.locator('button[title="复制"]').count(),
      state: await first.evaluate((el) => (el.closest('[data-entry-state]') || el).getAttribute('data-entry-state')),
      head: await first.locator('[data-tool-card-head]').getAttribute('aria-expanded'),
    };
  };
  const twin = await read(await openTwin(page, ctx, 'R244-BASH-DONE'));
  const view = await openSub(page, ctx, 'R244-BASH-DONE');
  const sub = await read(view);
  soft(sub.text, 'L7 展开后应能看到命令').toContain('echo R244OUT && ls R244DIR');
  soft(sub.text, 'L7 展开后应能看到输出第一行').toContain('R244-file-a');
  soft(sub.text, 'L7 展开后应能看到输出最后一行').toContain('R244-file-b');
  soft(sub.head, 'L7 卡头应已展开').toBe('true');
  soft(sub.text, 'L7 卡片整体文字应与主会话的 Bash 卡一致').toBe(twin.text);
  soft(sub.copies, 'L7 卡内复制按钮个数应与主会话一致').toBe(twin.copies);
  soft(sub.state, 'L7 完成后的卡片状态应与主会话一致').toBe(twin.state);
  const turnCount = await view.locator('[data-turn-role="turn"] [data-tool-card][data-tool-name="Bash"]').count();
  soft(turnCount, 'L7 这张 Bash 卡应在回复气泡里,与主会话同一种容器').toBe(1);
});

// ───────────────────────── L8 ─────────────────────────
test('L8 子代理工具结果带图片:缩略图加载成功、可点开大图,与主会话工具卡一致', async ({ page }) => {
  const readUse = { type: 'tool_use', id: 'toolu_r244_read1', name: 'Read', input: { file_path: '/private/tmp/r244-shot.png' } };
  const events = [
    { u: PROMPT, t: 0 },
    { a: [{ type: 'text', text: 'R244-IMG-LEAD 看图' }, readUse], usage: USAGE_A, t: 10 },
    { tr: [{ id: 'toolu_r244_read1', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_B64 } }], result: { type: 'image', file: { base64: PNG_B64, type: 'image/png', originalSize: 70 } } }], t: 12 },
    { a: [{ type: 'text', text: 'R244-IMG-DONE 完成' }], usage: USAGE_A, t: 20 },
  ];
  const ctx = seedStatic(uniqueTag('t'), { events, twin: true });
  await openWorkspace(page, ctx);
  const IMG = 'img[data-testid="tool-result-image"]';
  const read = async (scope) => {
    await expandAll(scope);
    const card = scope.locator('[data-tool-card][data-tool-name="Read"]');
    await expect(card, 'L8 范围内应恰有 1 张 Read 卡').toHaveCount(1, { timeout: 15_000 });
    await expandCards(scope);
    const imgs = card.first().locator(IMG);
    await expect(imgs, 'L8 卡里应恰有 1 张工具结果图片').toHaveCount(1, { timeout: 10_000 });
    const flags = () => imgs.evaluateAll((els) => els.map((e) => e.complete && e.naturalWidth > 0));
    const end = Date.now() + 10_000;
    let loaded = await flags();
    while (!loaded.every(Boolean) && Date.now() < end) { await page.waitForTimeout(200); loaded = await flags(); }
    return { meta: norm(await card.first().locator('[data-tool-card-meta]').innerText()), loaded, imgs };
  };
  const twin = await read(await openTwin(page, ctx, 'R244-IMG-DONE'));
  expect(twin.loaded, 'L8 孪生主会话图片应加载成功(夹具自检)').toEqual([true]);
  const view = await openSub(page, ctx, 'R244-IMG-DONE');
  const sub = await read(view);
  soft(sub.loaded, 'L8 子代理页图片应加载成功').toEqual([true]);
  soft(sub.meta, 'L8 卡头右侧文字应与主会话一致').toBe(twin.meta);
  await sub.imgs.first().click();
  await expect(page.getByRole('dialog', { name: /^图片预览/ }), 'L8 点图片后应出现名称以「图片预览」开头的放大层').toBeVisible({ timeout: 10_000 });
});

// ───────────────────────── L9 ─────────────────────────
test('L9 子代理再派了嵌套子代理:父级页面里有任务卡,点开进入嵌套子代理自己的页面,标题为「主会话标题 / 嵌套子代理名」,内容按回复气泡显示', async ({ page }) => {
  const tag = uniqueTag('t');
  const nid = 'toolu_r244_n_' + tag;
  const nestedUse = { type: 'tool_use', id: nid, name: 'Agent', input: { description: `R244 嵌套子代理 ${tag}`, prompt: 'R244-NESTED-PROMPT 嵌套任务', subagent_type: 'general-purpose', run_in_background: false } };
  const nestedAgentId = (await import('./helpers/transcripts.mjs')).subIds(tag).nestedAgentId;
  const events = [
    { u: PROMPT, t: 0 },
    { a: [{ type: 'text', text: 'R244-OUTER-LEAD 派嵌套' }, nestedUse], usage: USAGE_A, t: 10 },
    { tr: [{ id: nid, content: [{ type: 'text', text: 'R244-NESTED-RESULT' }], result: { status: 'completed', agentId: nestedAgentId, agentType: 'general-purpose', content: [{ type: 'text', text: 'R244-NESTED-RESULT' }] } }], t: 30 },
    { a: [{ type: 'text', text: 'R244-OUTER-DONE 外层完成' }], usage: USAGE_A, t: 40 },
  ];
  const nested = { events: [{ u: 'R244-NESTED-PROMPT 嵌套任务', t: 0 }, { a: [{ type: 'text', text: 'R244-NESTED-TEXT 嵌套回复' }], usage: USAGE_B, t: 10 }] };
  const ctx = seedStatic(tag, { events, nested });
  await openWorkspace(page, ctx);
  const outer = await openSub(page, ctx, 'R244-OUTER-DONE');
  await expandAll(outer);
  const card = outer.locator('[data-entry-state]').filter({ has: page.locator(`[title="${OPEN_VIEW_TITLE}"]`) }).first();
  await expect(card, 'L9 父级子代理页里应有嵌套子代理的任务卡').toBeVisible({ timeout: 15_000 });
  await card.hover();
  await card.locator(`[title="${OPEN_VIEW_TITLE}"]`).first().click({ timeout: 10_000 });
  const inner = page.locator('[data-cgui="subagent-view"]').filter({ hasText: 'R244-NESTED-TEXT' }).first();
  await expect(inner, 'L9 应进入嵌套子代理自己的页面(能看到它的回复)').toBeVisible({ timeout: 20_000 });
  const head = norm(await inner.innerText()).slice(0, 160);
  soft(head.startsWith(`${ctx.seed.marker} 请开始 /`), `L9 标题应以「主会话标题 /」开头;实际开头 = ${head.slice(0, 60)}`).toBe(true);
  soft(head, 'L9 标题斜杠之后应是嵌套子代理名').toMatch(/\/\s*(general-purpose|R244 嵌套子代理)/);
  const turns = (await bubbles(inner)).filter((b) => b.role === 'turn');
  soft(turns.length, 'L9 嵌套子代理页应有 1 个回复气泡').toBe(1);
  soft(turns[0]?.copyCount, 'L9 嵌套页的回复气泡有复制按钮').toBe(1);
  soft(turns[0]?.time, 'L9 嵌套页的回复气泡有时间').toMatch(TIME_RE);
  soft((await usageLines(inner)).map((u) => [u.input, u.output]), 'L9 嵌套页的用量行').toEqual([['700', '90']]);
});

// ───────────────────────── L10 ─────────────────────────
test('L10 子代理用待办清单工具建了清单:子代理页底部显示它自己的待办条(按最终进度),主会话自己的待办条不受影响', async ({ page }) => {
  const todo = (id, items) => ({ type: 'tool_use', id, name: 'TodoWrite', input: { todos: items.map(([content, status, activeForm]) => ({ content, status, activeForm })) } });
  const okRes = (id) => ({ tr: [{ id, content: 'Todos have been modified successfully', result: { oldTodos: [], newTodos: [] } }] });
  const events = [
    { u: PROMPT, t: 0 },
    { a: [todo('toolu_r244_td1', [['R244待办甲', 'completed', 'R244做甲'], ['R244待办乙', 'in_progress', 'R244做乙'], ['R244待办丙', 'pending', 'R244做丙']])], usage: USAGE_B, t: 10 },
    { ...okRes('toolu_r244_td1'), t: 12 },
    { a: [todo('toolu_r244_td2', [['R244待办甲', 'completed', 'R244做甲'], ['R244待办乙', 'completed', 'R244做乙'], ['R244待办丙', 'in_progress', 'R244做丙']])], usage: USAGE_B, t: 20 },
    { ...okRes('toolu_r244_td2'), t: 22 },
    { a: [{ type: 'text', text: 'R244-TODO-DONE 做完了' }], usage: USAGE_B, t: 30 },
  ];
  const ctx = seedStatic(uniqueTag('t'), { events, twin: true });
  await openWorkspace(page, ctx);
  // 两侧同一种读法:取页面上实际显示的元素的可见文字(innerText,带布局空白),不读脱离页面的复制节点
  const barOf = (scope) => scope.evaluate((root) => (root.innerText || '').replace(/\s+/g, ' '));
  const twinText = await barOf(await openTwin(page, ctx, 'R244-TODO-DONE'));
  const twinBar = await barOf(page.locator('body'));
  expect(twinBar, 'L10 孪生主会话的待办条(夹具自检:输入框上方显示进度与进行中事项)').toMatch(/任务清单 2\/3 67% R244做丙/);
  expect(twinText, 'L10 夹具自检').toContain('R244-TODO-DONE');
  const view = await openSub(page, ctx, 'R244-TODO-DONE');
  const subText = await barOf(view);
  soft(subText, 'L10 子代理页里应有待办条(标题、完成数、百分比、进行中事项)').toMatch(/任务清单 2\/3 67% R244做丙/);
  soft(subText, 'L10 待办条应是最后一次更新后的状态:乙已完成,不再显示「R244做乙」').not.toContain('R244做乙');
  const bar = view.getByText('任务清单', { exact: true }).first();
  const last = view.getByText('R244-TODO-DONE').first();
  const [bb, lb] = [await bar.boundingBox().catch(() => null), await last.boundingBox().catch(() => null)];
  soft(bb && lb ? bb.y > lb.y : false, 'L10 待办条应在子代理页底部(低于最后一段回复)').toBe(true);
  soft(await page.getByText('任务清单', { exact: true }).count(), 'L10 整个页面只应有一条待办条(子代理的),主会话输入框上方不应多出一条').toBe(1);
  // 回到母会话:主会话自己没有待办,不应出现子代理的待办条
  await view.getByRole('button', { name: /R244H/ }).first().click();
  await expect(view, 'L10 点标题回到母会话后子代理页应关闭').toHaveCount(0, { timeout: 10_000 });
  soft(await page.getByText('任务清单', { exact: true }).count(), 'L10 回到母会话后不应出现子代理的待办条').toBe(0);
  soft(await page.getByText('R244做丙').count(), 'L10 回到母会话后页面上不应出现子代理的待办事项').toBe(0);
});

// ───────────────────────── L11 ─────────────────────────
test('L11 子代理正在运行:状态行与同状态的主会话在同一位置、同样格式显示「已用时长 · 状态词」并随时间增长;被停止后未完成的 Bash 显示「已停止」而不是一直转圈', async ({ page }) => {
  // 状态行位置(接口文件补充事实):最后一段是工具分组且在跑工具时,「用时 · 状态词」挂在分组头行(data-work-group-head)里;工具在跑时状态词 = 该工具的标题(这里是 Bash 的描述「长命令」)
  const STATUS_RE = /(\d+)\s*s\s*·\s*([^\s·]+)/;
  const liveHead = (scope) => scope.locator('[data-work-group][data-work-group-live="true"] [data-work-group-head]').first();
  const readStatus = async (scope) => {
    const head = liveHead(scope);
    if (!(await head.count())) return null;
    const t = norm(await head.innerText());
    const m = t.match(STATUS_RE);
    return m ? { seconds: Number(m[1]), word: m[2], head: t } : null;
  };

  // 一、孪生主会话:主会话自己的 Bash 在跑(同一个工具、同一个描述),在分组头行读状态行
  const twinCtx = seedWorkspace(uniqueTag('q'));
  writeScenario(twinCtx.workspaceName, { form: 'main-running' });
  await openNewSession(page, twinCtx);
  await sendText(page, `你好 ${uniqueTag('M')}`);
  await expect(stopBtn(page).first(), '主会话:发送后应出现停止键').toBeVisible({ timeout: 20_000 });
  await expect(liveHead(page), '主会话:最后一段是正在跑工具的分组,应有 data-work-group-live 的分组头行').toBeVisible({ timeout: 20_000 });
  await expect.poll(() => readStatus(page), { message: '主会话:分组头行里应有状态行「N s · 词」(夹具自检)', timeout: 15_000 }).not.toBeNull();
  const t1 = await readStatus(page);
  await page.waitForTimeout(3000);
  const t2 = await readStatus(page);
  expect(t1.word, '主会话:工具在跑时状态词应是该工具的标题(夹具自检)').toBe('长命令');
  expect((t2 ? t2.seconds : -999) - t1.seconds, `主会话:3 秒后已用时长应增长(夹具自检;之前 ${JSON.stringify(t1)},之后 ${JSON.stringify(t2)})`).toBeGreaterThanOrEqual(2);
  await stopBtn(page).first().click();
  await expect(stopBtn(page), '主会话:点停止后回合应结束').toHaveCount(0, { timeout: 30_000 });

  // 二、子代理页:同一个工具(Bash「长命令」)在跑,同一位置找同样的状态行
  const ctx = seedWorkspace(uniqueTag('r'));
  writeScenario(ctx.workspaceName, { form: 'sub-running' });
  await openNewSession(page, ctx);
  await sendText(page, `你好 ${uniqueTag('M')}`);
  await expect(stopBtn(page).first(), '发送后应出现停止键').toBeVisible({ timeout: 20_000 });
  await expandGroup(page);
  const view = await openSubagentView(page);
  await expect(view, '子代理页应显示运行中的状态').toContainText('工作中', { timeout: 20_000 });
  await expect(liveHead(view), 'L11 子代理页:最后一段是正在跑工具的分组,应与主会话同样有 data-work-group-live 的分组头行').toBeVisible({ timeout: 20_000 });
  await soft.poll(() => readStatus(view), { message: 'L11 子代理页的分组头行里应有与主会话同样的状态行「N s · 词」', timeout: 15_000 }).not.toBeNull();
  const s1 = await readStatus(view);
  await page.waitForTimeout(3000);
  const s2 = await readStatus(view);
  soft(s1 ? s1.word : null, `L11 子代理页状态词应与主会话一致(工具在跑 = 该工具的标题);主会话 ${JSON.stringify(t1)},子代理 ${JSON.stringify(s1)}`).toBe(t1.word);
  soft(s2 && s1 ? s2.seconds - s1.seconds : -999, `L11 3 秒后已用时长应增长(之前 ${JSON.stringify(s1)},之后 ${JSON.stringify(s2)})`).toBeGreaterThanOrEqual(2);

  // 运行中的工具分组默认收起,先点头行展开才看得到 Bash 卡
  const head = liveHead(view);
  if ((await head.getAttribute('aria-expanded')) !== 'true') await head.click();
  const cards = view.locator('[data-tool-card][data-tool-name="Bash"]');
  await expect(cards.first(), '展开分组后子代理页应有运行中的 Bash 卡').toBeVisible({ timeout: 20_000 });
  const stateOf = () => cards.evaluateAll((els) => els.map((el) => (el.closest('[data-entry-state]') || el).getAttribute('data-entry-state')));
  const running = await stateOf();
  await view.locator('button[title="停止该子代理/teammate"]').click();
  // 被停止后分组不再是运行中状态;逐个展开所有分组头行,再核对每一张 Bash 卡
  await expect(view.locator('[data-work-group-head]').first(), '停止后应仍有工具分组头行').toBeVisible({ timeout: 30_000 });
  await expect(view, '停止后子代理页的状态应变为已停止').toContainText('已停止', { timeout: 30_000 });
  // 停止后页面会重绘,分组可能被重新收起或多出一个:反复展开直到所有 Bash 卡都显示「已停止」或超时
  const settle = Date.now() + 15_000;
  do {
    await expandAll(view);
  } while (Date.now() < settle && !(await cards.evaluateAll((els) => els.length > 0 && els.every((e) => /已停止/.test(e.innerText)))));
  await expandAll(view);
  const finalTexts = await cards.evaluateAll((els) => els.map((e) => (e.innerText || '').replace(/\s+/g, ' ').trim()));
  const finalStatus = await cards.evaluateAll((els) => els.map((e) => e.getAttribute('data-status')));
  soft(finalTexts.length, `L11 整个子代理页只应有 1 张 Bash 卡(同一条回复不应显示两遍);实际各卡文字 ${JSON.stringify(finalTexts)}`).toBe(1);
  soft(finalTexts.every((t) => t.includes('已停止')), `L11 停止后每一张未完成的 Bash 卡都应显示「已停止」;各卡文字 ${JSON.stringify(finalTexts)},各卡状态 ${JSON.stringify(finalStatus)}`).toBe(true);
  soft(finalStatus.some((st) => st === 'run'), `L11 停止后不应还有一张 Bash 卡停在运行中(转圈)状态;各卡状态 ${JSON.stringify(finalStatus)}`).toBe(false);
  soft(JSON.stringify(await stateOf()), 'L11 停止后 Bash 卡的 entry 状态应与运行中不同').not.toBe(JSON.stringify(running));
});

// ───────────────────────── L14 ─────────────────────────
test('L14【回归】打开主会话页面本身:气泡顺序、时间、复制 / 重做 / 分叉按钮、用量行与改动前一致', async ({ page }) => {
  const ctx = seedStatic(uniqueTag('t'), { events: mainEvents(), twin: true });
  await openWorkspace(page, ctx);
  const list = await openTwin(page, ctx, 'R244-TURN2');
  const b = await bubbles(list);
  expect(b.map((x) => x.role), 'L14 主会话气泡顺序').toEqual(['turn', 'user', 'turn']);
  expect(b.filter((x) => x.role === 'turn').map((x) => [x.copyCount, x.copyTopRight]), 'L14 每个回复气泡右上各有 1 个复制按钮').toEqual([[1, true], [1, true]]);
  expect(b.every((x) => TIME_RE.test(x.time || '')), 'L14 每个气泡都有时间').toBe(true);
  expect((await usageLines(list)).map((u) => [u.input, u.output, u.hit]), 'L14 用量行').toEqual([['2,400', '680', '88.0%'], ['700', '90', '86.0%']]);
  expect(await list.locator('button[title="回滚到这条 AI 回复之前,让 AI 重新生成(包括重新调工具)"]').count(), 'L14 每个回复有「重做」按钮').toBe(2);
  expect(await list.locator('button[title^="从这条回复分叉出一条新线"]').count(), 'L14 每个回复有「分叉」按钮').toBe(2);
  expect(await list.locator('button[title^="从这条消息分叉出一条新线"]').count(), 'L14 每条用户消息有「分叉」按钮').toBe(2);
  const scrollable = await list.evaluate((root) => {
    let el = root;
    while (el && !(el.scrollHeight > el.clientHeight + 1 && /(auto|scroll)/.test(getComputedStyle(el).overflowY))) el = el.parentElement;
    if (!el) return 'no-scroll-container-or-fits';
    el.scrollTop = 0; const top = el.scrollTop; el.scrollTop = 40; return `${top}->${el.scrollTop > 0}`;
  });
  expect(['no-scroll-container-or-fits', '0->true'], `L14 消息区能滚动(或内容不足一屏);实际 ${scrollable}`).toContain(scrollable);
});
