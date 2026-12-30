// r225 「放任」「不打扰」档、提问、中途切档、「始终允许」不切档:行为清单第 8–13 条(第 14 条由已有单元测试与第三方自动档套件覆盖,本套件不写)。
import { test, expect } from '@playwright/test';
import { UI_SELECT_SELECTOR, selectUiOption } from '../ui-select-helper.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scene, startTurn, awaitResults, expectAnyCard, expectNormalCard, denyCurrent, clickAllow, waitCard, cardKind, currentCard, normalCard, askCard, setMode, modeButton, MODE,
  DENY_REASON_DONTASK, rememberOptions, withHomeFiles, homeSettings, homeDir, useCleanup, API } from './helpers/kit.mjs';
import { dataRoot } from './helpers/fixtures.mjs';

useCleanup();
const bash = (command) => ({ name: 'Bash', input: { command, description: 'r225' } });
const ASK = { questions: [{ question: 'Pick one?', header: 'Pick', options: [{ label: 'AlphaOpt', description: 'a' }, { label: 'BetaOpt', description: 'b' }], multiSelect: false }] };

test('N08 放任_rm -rf目录与git push --force_不弹卡直接执行', async ({ page }) => {
  const w = await scene(page, 'n08', { mode: 'bypassPermissions', files: { 'dd/x.txt': 'x' } });
  await startTurn(page, [bash('rm -rf dd'), bash('git push --force origin main')]);
  const { results, cards } = await awaitResults(page, w.t0, 2, { stopOnCard: true });
  expect(cards, `放任档不应弹卡,实际出现过:${JSON.stringify(cards)}`).toEqual([]);
  expect(results.length, '两个调用都应拿到结果').toBe(2);
  expect(w.exists('dd'), 'rm -rf 应已直接执行(目录被删)').toBe(false);
  expect(results[1].text, 'git push 应已真正执行(报的是 git 自己的错,不是权限拒绝)').toMatch(/fatal|not a git repository|origin/i);
});

test('N09a 不打扰_读文件与git status_直接执行', async ({ page }) => {
  const w = await scene(page, 'n09a', { mode: 'dontAsk', git: true, files: { 'note.txt': 'R225-READ-ME' } });
  await startTurn(page, [{ name: 'Read', input: { file_path: path.join(w.cwd, 'note.txt') } }, bash('git status')]);
  const { results, cards } = await awaitResults(page, w.t0, 2);
  expect(cards, `只读操作不应弹卡,实际出现过:${JSON.stringify(cards)}`).toEqual([]);
  expect(results.length, '两个调用都应拿到结果').toBe(2);
  expect(results[0].is_error, 'Read 不应被拒绝').toBe(false);
  expect(results[0].text, 'Read 应读到文件内容').toContain('R225-READ-ME');
  expect(results[1].is_error, 'git status 不应被拒绝').toBe(false);
  expect(results[1].text, 'git status 应输出仓库状态').toMatch(/On branch|No commits yet|nothing to commit|Untracked/);
});

test('N09b 不打扰_写文件rm mkdir网页抓取_不弹卡不执行并显示中文拒绝原因', async ({ page }) => {
  const w = await scene(page, 'n09b', { mode: 'dontAsk', files: { 'victim.txt': 'keep' } });
  await startTurn(page, [
    { name: 'Write', input: { file_path: path.join(w.cwd, 'new.txt'), content: 'n' } },
    bash('rm victim.txt'), bash('mkdir d1'),
    { name: 'WebFetch', input: { url: 'https://r225-unlisted.example.invalid/page', prompt: 'x' } },
  ]);
  const { results, cards } = await awaitResults(page, w.t0, 4);
  expect(cards, `不打扰档不应弹卡,实际出现过:${JSON.stringify(cards)}`).toEqual([]);
  expect(results.length, '四个调用都应拿到结果').toBe(4);
  expect(results.map((r) => r.is_error), '四个调用都应被拒绝').toEqual([true, true, true, true]);
  expect(w.exists('new.txt'), '写文件不应执行').toBe(false);
  expect(w.exists('victim.txt'), 'rm 不应执行').toBe(true);
  expect(w.exists('d1'), 'mkdir 不应执行').toBe(false);
  await expect(page.getByText(DENY_REASON_DONTASK).first(), '对话里应显示中文拒绝原因「当前为「不打扰」档:未预授权的操作一律拒绝。切换权限档位后重试。」').toBeVisible({ timeout: 15_000 });
  // 每个被拒绝的调用各有一行拒绝提示(接口文件第四节第 9 条)。网页抓取在沙箱里即使被执行也会失败,只看工具结果分不出,须看拒绝提示行。
  const denialRows = page.locator('[data-testid="denial-notice"]').filter({ hasText: DENY_REASON_DONTASK });
  for (const [tool, n] of [['Write', 1], ['Bash', 2], ['WebFetch', 1]]) {
    await expect(denialRows.filter({ hasText: `已拒绝 ${tool}` }), `应有 ${n} 行「已拒绝 ${tool}…」并带中文拒绝原因`).toHaveCount(n, { timeout: 15_000 });
  }
});

test('N10 不打扰_MCP自动执行名单内的服务器直接执行_名单外被拒绝', async ({ page }) => {
  const server = path.join(path.dirname(fileURLToPath(import.meta.url)), 'helpers', 'mcp-server.mjs');
  const marks = path.join(dataRoot(), 'mcp-marks.txt');
  const cfg = JSON.stringify({ mcpServers: Object.fromEntries(['r225a', 'r225b'].map((n) => [n, { type: 'stdio', command: process.execPath, args: [server, n, marks], env: {} }])) }, null, 2);
  await withHomeFiles([homeSettings({}), { file: path.join(homeDir(), '.claude.json'), content: cfg }, { file: path.join(homeDir(), '.claude', '.claude.json'), content: cfg }], async () => {
    const put = await fetch(`${API()}/api/mcp/r225a/autoapprove`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ on: true }) });
    expect(put.status, `前置:把 r225a 加入自动执行名单应 200(${(await put.text()).slice(0, 200)})`).toBe(200);
    const w = await scene(page, 'n10', { mode: 'dontAsk' });
    await startTurn(page, [{ name: 'mcp__r225a__ping', input: {} }, { name: 'mcp__r225b__ping', input: {} }]);
    const { results, cards } = await awaitResults(page, w.t0, 2);
    expect(cards, `不应弹卡,实际出现过:${JSON.stringify(cards)}`).toEqual([]);
    expect(results.length, '两个调用都应拿到结果').toBe(2);
    expect(results[0].is_error, `名单内的 r225a 应直接执行(结果:${results[0].text.slice(0, 200)})`).toBe(false);
    expect(results[0].text).toContain('R225-PONG-r225a');
    expect(results[1].is_error, '名单外的 r225b 应被拒绝').toBe(true);
    const called = fs.existsSync(marks) ? fs.readFileSync(marks, 'utf8') : '';
    expect(called.includes('r225a'), 'r225a 的工具应真的被执行').toBe(true);
    expect(called.includes('r225b'), 'r225b 的工具不应被执行').toBe(false);
  });
});

async function answerAsk(page) {
  const k = await waitCard(page, 45_000);
  expect(k, `模型提问应弹提问卡,实际:${k === null ? '没有任何卡' : k}`).toBe('ask');
  await askCard(page).getByRole('button', { name: /AlphaOpt/ }).click();
  await askCard(page).getByRole('button', { name: /^提交/ }).click();
}
for (const [id, mode] of [['N11a', 'acceptEdits'], ['N11b', 'bypassPermissions']]) {
  test(`${id} ${MODE[mode]}_模型向用户提问_弹提问卡_作答后模型收到答案`, async ({ page }) => {
    const w = await scene(page, id.toLowerCase(), { mode });
    await startTurn(page, [{ name: 'AskUserQuestion', input: ASK }]);
    await answerAsk(page);
    const { results } = await awaitResults(page, w.t0, 1);
    expect(results.length, '模型应拿到提问的结果').toBe(1);
    expect(results[0].is_error, '作答后不应是错误').toBe(false);
    expect(results[0].text, '模型收到的结果里应含所选答案 AlphaOpt').toContain('AlphaOpt');
  });
}

test('N11c 不打扰_模型向用户提问_被拒绝且不弹提问卡', async ({ page }) => {
  const w = await scene(page, 'n11c', { mode: 'dontAsk' });
  await startTurn(page, [{ name: 'AskUserQuestion', input: ASK }]);
  const { results, cards } = await awaitResults(page, w.t0, 1, { stopOnCard: true });
  expect(cards, `不打扰档不应弹提问卡,实际出现过:${JSON.stringify(cards)}`).toEqual([]);
  expect(results.length, '模型应拿到 1 个结果').toBe(1);
  expect(results[0].is_error, '提问应被拒绝').toBe(true);
});

test('N12 回合进行中把档位从接受编辑切到放任_之后的rm不再弹卡直接执行', async ({ page }) => {
  const w = await scene(page, 'n12', { mode: 'acceptEdits', files: { 'first.txt': '1', 'second.txt': '2' } });
  await startTurn(page, [bash('rm first.txt'), bash('rm second.txt')]);
  await expectAnyCard(page, '切档前的第一次 rm');
  await setMode(page, 'bypassPermissions');
  // 第一张卡切档后是否还在不作要求;还在就拒绝掉,让回合继续走到第二条命令
  // 取到卡之后卡才消失时,点击会落空,按「卡已消失」处理,不报错
  const { loc: firstCard } = await currentCard(page);
  if (firstCard) await firstCard.getByRole('button', { name: '拒绝', exact: true }).click({ timeout: 3_000 }).catch(() => {});
  await expect.poll(() => cardKind(page), { timeout: 15_000, message: '第一张卡处理后界面上不应再有卡' }).toBeNull();
  const { results, cards } = await awaitResults(page, w.t0, 2, { stopOnCard: true });
  expect(cards, `切到放任后第二次 rm 不应再弹卡,实际出现过:${JSON.stringify(cards)}`).toEqual([]);
  expect(results.length, '两个调用都应拿到结果').toBe(2);
  expect(w.exists('second.txt'), '切到放任后 second.txt 应被直接删除').toBe(false);
});

test('N13 逐步确认_选始终允许并点允许_档位不变_之后mkdir仍弹卡_不写settings.local.json', async ({ page }) => {
  const w = await scene(page, 'n13', { mode: 'default' });
  await startTurn(page, [{ name: 'Write', input: { file_path: path.join(w.cwd, 'w1.txt'), content: 'hi' } }, bash('mkdir d1')]);
  const card = await expectNormalCard(page, '逐步确认档的 Write');
  await selectUiOption(page, card.locator(UI_SELECT_SELECTOR).first(), { label: '始终允许（写入权限规则）' });
  await clickAllow(card);
  await expect.poll(() => w.exists('w1.txt'), { timeout: 30_000, message: '允许后 Write 应已执行' }).toBe(true);
  const k = await waitCard(page, 45_000);
  expect(k, `选过「始终允许」后,mkdir 在逐步确认档仍应弹卡,实际:${k === null ? '没有任何卡' : k}`).not.toBeNull();
  await expect(modeButton(page), '档位应仍显示「逐步确认」').toContainText(MODE.default);
  expect(w.exists('d1'), '卡弹出期间 mkdir 不应已执行').toBe(false);
  expect(w.exists('.claude/settings.local.json'), '工作区里不应出现 .claude/settings.local.json').toBe(false);
});

// ---------- r227:写文件确认卡的「始终允许」与路径首尾空白 ----------
const NBSP = String.fromCharCode(0xA0);
const BOM = String.fromCharCode(0xFEFF);
/** 工作区真实路径;先确认不含空白字符。 */
function realCwd(w) {
  const real = fs.realpathSync(w.cwd);
  expect(/\s/.test(real), `前置:工作区真实路径不应含空白字符,实际:${JSON.stringify(real)}`).toBe(false);
  return real;
}
/** 写文件卡上的预览规则文字(「将写入权限规则:」之后的部分,只去掉分隔用的半角空格与末尾换行)。 */
async function previewRule(card) {
  const preview = card.locator('[data-testid="always-rule-preview"]');
  await expect(preview, '选中「始终允许」后应出现规则预览').toBeVisible({ timeout: 10_000 });
  const text = await preview.innerText();
  expect(text, '预览应以「将写入权限规则」开头').toContain('将写入权限规则');
  return text.replace(/^[\s\S]*?将写入权限规则[:：]/, '').replace(/^ +/, '').replace(/[\r\n]+$/, '');
}
/** 路径带首尾空白的写文件卡:要么没有「始终允许」,要么选中后规则文字里没有任何空白字符。 */
async function expectNoWhitespaceRule(page, what) {
  const { kind, loc } = await expectAnyCard(page, what);
  const opts = kind === 'normal' ? await rememberOptions(loc) : [];
  const always = opts.find((o) => o.includes('始终允许'));
  if (!always) {
    expect((await loc.innerText()).includes('始终允许'), `${what}:没有「始终允许」选项时整张卡也不应出现「始终允许」,选项:${JSON.stringify(opts)}`).toBe(false);
    return;
  }
  await selectUiOption(page, loc.locator(UI_SELECT_SELECTOR).first(), { label: always });
  const rule = await previewRule(loc);
  expect(rule.length > 0 && !/\s/.test(rule), `${what}:规则文字里不应含任何空白字符,实际:${JSON.stringify(rule)}`).toBe(true);
}

test('W1 逐步确认_Write路径开头一个空格_卡上无始终允许或规则不含空白_拒绝后没有note.txt', async ({ page }) => {
  const w = await scene(page, 'w1', { mode: 'default' });
  const real = realCwd(w);
  await startTurn(page, [{ name: 'Write', input: { file_path: ' ' + real + '/note.txt', content: 'w1' } }]);
  await expectNoWhitespaceRule(page, '路径开头为半角空格的 Write');
  await denyCurrent(page);
  await awaitResults(page, w.t0, 1);
  expect(w.exists('note.txt'), '点「拒绝」后工作区里不应有 note.txt').toBe(false);
});

test('W2 逐步确认_Write路径开头为不换行空格与BOM_卡上无始终允许或规则不含空白_拒绝后没有note.txt', async ({ page }) => {
  const w = await scene(page, 'w2', { mode: 'default' });
  const real = realCwd(w);
  for (const [name, lead] of [['不换行空格', NBSP], ['BOM', BOM]]) {
    const t0 = Date.now();
    await startTurn(page, [{ name: 'Write', input: { file_path: lead + real + '/note.txt', content: 'w2' } }]);
    await expectNoWhitespaceRule(page, `路径开头为${name}的 Write`);
    await denyCurrent(page);
    await awaitResults(page, t0, 1);
    await expect.poll(() => cardKind(page), { timeout: 15_000, message: `${name}那张卡处理后界面上不应再有卡` }).toBeNull();
    expect(w.exists('note.txt'), `${name}:点「拒绝」后工作区里不应有 note.txt`).toBe(false);
  }
});

test('W3 逐步确认_Write正常路径_提供始终允许_规则正好是Edit(/真实路径/note.txt)_拒绝后没有note.txt', async ({ page }) => {
  const w = await scene(page, 'w3', { mode: 'default' });
  const real = realCwd(w);
  await startTurn(page, [{ name: 'Write', input: { file_path: real + '/note.txt', content: 'w3' } }]);
  const card = await expectNormalCard(page, '路径正常的 Write');
  const opts = await rememberOptions(card);
  expect(opts, '「记住」下拉里应有「始终允许（写入权限规则）」').toContain('始终允许（写入权限规则）');
  await selectUiOption(page, card.locator(UI_SELECT_SELECTOR).first(), { label: '始终允许（写入权限规则）' });
  expect(await previewRule(card), '规则文字应正好是 Edit(/ + 工作区真实路径 + /note.txt)').toBe('Edit(/' + real + '/note.txt)');
  await denyCurrent(page);
  await awaitResults(page, w.t0, 1);
  expect(w.exists('note.txt'), '点「拒绝」后工作区里不应有 note.txt').toBe(false);
});
