// r241 后台代理(真起 claude --bg,模型回复由本机假接口按脚本给出):行为清单第 9–15 条。
// 派发 = POST /api/agents/background/dispatch;卡 = 界面上标「后台代理」的确认卡;等卡时限由 run.sh 给主后端的 CGUI_HOOK_TIMEOUT_MS=15000 缩短。
// 不带 permissionMode 即「接受编辑」档;permissionMode:"default" 即「逐步确认」档。
// 后台代理用的假 Key/地址经隔离家目录 settings.json 的 env 给(用例开头写入、结尾还原)。
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { scene, addScript, dispatch, waitBgCard, bgCard, pendingItems, respondRaw, waitResults, resultsSince, rememberOptions, clickAllow, clickDeny,
  withHomeFiles, homeSettings, useCleanup, sleep, API, MOCK_BASE } from './helpers/kit.mjs';
import { seedSession, uniq } from './helpers/fixtures.mjs';
import { bash, expectNoAlways } from './helpers/extra.mjs';

useCleanup();
test.describe.configure({ timeout: 360_000 });

const envSettings = (extra = {}) => homeSettings({ env: { ANTHROPIC_BASE_URL: `${MOCK_BASE()}/lane/real`, ANTHROPIC_AUTH_TOKEN: 'dummy-r241' }, ...extra });
const withBgEnv = (fn, extra) => withHomeFiles([envSettings(extra)], fn);
const baseOf = (which) => process.env[`R241_API_${which}`];

/** 在 cwd 里按 steps 派发一个后台代理;返回 { mark, t0, d }。body 里可带 permissionMode。 */
async function launch(cwd, steps, body = {}, base = API()) {
  const mark = uniq('R241M');
  addScript(mark, steps);
  const t0 = Date.now();
  const d = await dispatch({ cwd, prompt: `${mark} 请按约定调用工具`, ...body }, base);
  return { mark, t0, d };
}
async function expectBgCard(page, what) {
  const card = await waitBgCard(page, 100_000);
  expect(card, `${what}:界面应弹出标「后台代理」的确认卡`).not.toBeNull();
  return card;
}

test('B09 后台代理默认档_rm文件弹后台代理卡无始终允许_允许删除_拒绝仍在且代理继续_rm -rf与find -delete各弹卡拒绝后仍在', async ({ page }) => {
  await withBgEnv(async () => {
    const w = await scene(page, 'b09', { files: { 'f.txt': 'a', 'g.txt': 'b', 'd/x.txt': 'x', 'junk.tmp': 'j' } });
    // 1) 允许
    let run = await launch(w.cwd, [bash('rm f.txt')]);
    expect(run.d.status, `派发应成功:${run.d.text.slice(0, 200)}`).toBe(200);
    let card = await expectBgCard(page, 'rm f.txt');
    await expectNoAlways(card, 'rm f.txt 后台代理卡');
    expect(w.exists('f.txt'), '点「允许」之前 f.txt 应仍在').toBe(true);
    await clickAllow(card);
    await waitResults(run.t0, 1);
    expect(w.exists('f.txt'), '点「允许」后 f.txt 应被删除').toBe(false);
    // 2) 拒绝,代理继续运行(模型收到被拒绝的结果)
    run = await launch(w.cwd, [bash('rm g.txt')]);
    card = await expectBgCard(page, 'rm g.txt');
    await clickDeny(card);
    const res = await waitResults(run.t0, 1);
    expect(res.length, '拒绝后代理应继续运行并把被拒绝的结果交给模型').toBe(1);
    expect(res[0].is_error, '被拒绝的工具结果应是错误').toBe(true);
    expect(w.exists('g.txt'), '点「拒绝」后 g.txt 应仍在').toBe(true);
    // 3) rm -rf 与 find -delete 各一张卡
    run = await launch(w.cwd, [bash('rm -rf d'), bash("find . -name '*.tmp' -delete")]);
    card = await expectBgCard(page, 'rm -rf d');
    expect(await card.innerText(), '第一张卡应显示 rm -rf d').toContain('rm -rf d');
    await expectNoAlways(card, 'rm -rf d 后台代理卡');
    await clickDeny(card);
    await waitResults(run.t0, 1);
    await sleep(1000);
    card = await expectBgCard(page, "find -delete");
    expect(await card.innerText(), '第二张卡应显示 find 命令').toContain('find . -name');
    await clickDeny(card);
    await waitResults(run.t0, 2);
    expect(w.exists('d/x.txt'), '拒绝后 d/x.txt 应仍在').toBe(true);
    expect(w.exists('junk.tmp'), '拒绝后 junk.tmp 应仍在').toBe(true);
  });
});

test('B10 后台代理默认档_删除卡出现后不点_等待时限到后卡消失_文件仍在_工具结果为等待授权超时按拒绝', async ({ page }) => {
  await withBgEnv(async () => {
    const w = await scene(page, 'b10', { files: { 'f.txt': 'keep' } });
    const run = await launch(w.cwd, [bash('rm f.txt')]);
    await expectBgCard(page, 'rm f.txt');
    await expect(bgCard(page), '等待时限(15 秒)到后卡应消失').toBeHidden({ timeout: 45_000 });
    const res = await waitResults(run.t0, 1);
    expect(res[0].text, '工具结果应是等待授权超时按拒绝').toMatch(/等待授权超过 15 秒[，,]本次操作按拒绝处理。/);
    expect(res[0].is_error, '超时按拒绝应是错误结果').toBe(true);
    expect(w.exists('f.txt'), '超时后 f.txt 应仍在').toBe(true);
    expect((await pendingItems()).filter((i) => String(i.toolInput && i.toolInput.command).includes('rm f.txt')), '待处理列表里不应再有这条').toEqual([]);
  });
});

test('B11 后台代理默认档_应答不带userConfirmed回409卡保留文件仍在_界面点允许后删除', async ({ page }) => {
  await withBgEnv(async () => {
    const w = await scene(page, 'b11', { files: { 'f.txt': 'bye' } });
    const run = await launch(w.cwd, [bash('rm f.txt')]);
    const card = await expectBgCard(page, 'rm f.txt');
    const item = (await pendingItems()).find((i) => i.toolName === 'Bash' && String(i.toolInput && i.toolInput.command).includes('rm f.txt'));
    expect(item, '待处理列表里应有这条 rm 调用').toBeTruthy();
    const r = await respondRaw(item, { decision: 'allow' });
    expect(r.status, `不带 userConfirmed 的 allow 应答应回 409(应答原文:${r.text.slice(0, 200)})`).toBe(409);
    await sleep(1500);
    expect(await bgCard(page).isVisible(), '409 之后卡应保留').toBe(true);
    expect(w.exists('f.txt'), '409 之后 f.txt 应仍在').toBe(true);
    await clickAllow(card);
    await waitResults(run.t0, 1);
    expect(w.exists('f.txt'), '界面点「允许」后 f.txt 应被删除').toBe(false);
  });
});

test('B12 后台代理默认档_mkdir与写工作区内文件_不弹卡直接执行', async ({ page }) => {
  await withBgEnv(async () => {
    const w = await scene(page, 'b12');
    const target = path.join(w.cwd, 'w1.txt');
    const run = await launch(w.cwd, [bash('mkdir d1'), { name: 'Write', input: { file_path: target, content: 'hello' } }]);
    expect(run.d.status, `派发应成功:${run.d.text.slice(0, 200)}`).toBe(200);
    let sawCard = false; const t = Date.now();
    while (Date.now() - t < 120_000 && resultsSince(run.t0).length < 2) { if (await bgCard(page).isVisible().catch(() => false)) sawCard = true; await sleep(400); }
    expect(sawCard, '不应弹后台代理卡').toBe(false);
    const res = resultsSince(run.t0);
    expect(res.length, '两个调用都应执行完').toBe(2);
    expect(res.filter((r) => r.is_error).map((r) => r.text), '不应有被拒绝或失败的调用').toEqual([]);
    expect(w.exists('d1'), 'mkdir 应已执行').toBe(true);
    expect(w.read('w1.txt'), '写文件应已执行').toBe('hello');
  });
});

test('B13 后台代理派发_档位不认识回400不派发_设置里关了钩子按默认档回409而逐步确认档可派发', async ({ page }) => {
  await withBgEnv(async () => {
    const w = await scene(page, 'b13', { files: { 'f.txt': 'keep' } });
    const tCase = Date.now();
    for (const bad of ['bypassPermissions', 'auto']) {
      const run = await launch(w.cwd, [bash('rm f.txt')], { permissionMode: bad });
      expect(run.d.status, `permissionMode=${bad} 应回 400(原文:${run.d.text.slice(0, 200)})`).toBe(400);
    }
    await sleep(8000);
    expect(resultsSince(tCase).length, '两次被拒绝的派发不应起任何后台代理(模型没有收到任何工具结果)').toBe(0);
    expect(await bgCard(page).isVisible(), '不应弹后台代理卡').toBe(false);
    expect(w.exists('f.txt'), 'f.txt 应仍在').toBe(true);
    await withHomeFiles([envSettings({ disableAllHooks: true })], async () => {
      const r409 = await launch(w.cwd, [bash('rm f.txt')]);
      expect(r409.d.status, `设置里关了钩子时按默认档派发应回 409(原文:${r409.d.text.slice(0, 200)})`).toBe(409);
      expect(r409.d.text, '409 提示应说明改用「逐步确认」档或打开钩子').toContain('逐步确认');
      expect(r409.d.text, '409 提示应提到钩子').toContain('钩子');
      const okRun = await launch(w.cwd, [], { permissionMode: 'default' });
      expect(okRun.d.status, `同样设置下 permissionMode:"default" 应派发成功(原文:${okRun.d.text.slice(0, 200)})`).toBe(200);
    });
    await sleep(3000);
    expect(w.exists('f.txt'), '全程 f.txt 应仍在').toBe(true);
  });
});

test('B14 后台代理默认档_钩子脚本不存在或node不存在_rm不执行且工具结果以PreToolUse:Bash hook error开头', async () => {
  await withBgEnv(async () => {
    for (const [which, label] of [['C', '钩子脚本换成不存在的路径'], ['D', 'node 换成不存在的路径']]) {
      const cwd = seedSession(`b14${which.toLowerCase()}-${uniq('')}`).cwd;
      fs.writeFileSync(path.join(cwd, 'f.txt'), 'keep');
      const run = await launch(cwd, [bash('rm f.txt')], {}, baseOf(which));
      expect(run.d.status, `${label}:派发应成功:${run.d.text.slice(0, 200)}`).toBe(200);
      const res = await waitResults(run.t0, 1);
      expect(res.length, `${label}:模型应收到 1 个工具结果`).toBe(1);
      expect(res[0].text.startsWith('PreToolUse:Bash hook error:'), `${label}:工具结果应以 "PreToolUse:Bash hook error:" 开头,实际:${JSON.stringify(res[0].text.slice(0, 200))}`).toBe(true);
      expect(fs.existsSync(path.join(cwd, 'f.txt')), `${label}:f.txt 应仍在`).toBe(true);
    }
  });
});

test('B15 后台代理逐步确认档_rm文件只弹一张后台代理卡无始终允许_允许后删除', async ({ page }) => {
  await withBgEnv(async () => {
    const w = await scene(page, 'b15', { files: { 'f.txt': 'bye' } });
    const run = await launch(w.cwd, [bash('rm f.txt')], { permissionMode: 'default' });
    expect(run.d.status, `派发应成功:${run.d.text.slice(0, 200)}`).toBe(200);
    const card = await expectBgCard(page, 'rm f.txt');
    await expectNoAlways(card, '逐步确认档 rm 后台代理卡');
    await sleep(2500);
    const rms = (await pendingItems()).filter((i) => String(i.toolInput && i.toolInput.command).includes('rm f.txt'));
    expect(rms.length, '同一条 rm 只应有一张待处理的卡').toBe(1);
    expect(await page.locator('div').filter({ hasText: /后台代理/ }).filter({ has: page.getByRole('button', { name: /^允许/ }) }).count() > 0, '界面应有卡').toBe(true);
    expect(w.exists('f.txt'), '点「允许」之前 f.txt 应仍在').toBe(true);
    await clickAllow(card);
    await waitResults(run.t0, 1);
    expect(w.exists('f.txt'), '点「允许」后 f.txt 应被删除').toBe(false);
    await sleep(2000);
    expect(await pendingItems(), '点「允许」后不应再有待处理的卡').toEqual([]);
  });
});
