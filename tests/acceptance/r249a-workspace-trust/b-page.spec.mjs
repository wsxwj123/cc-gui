// 行为清单 1–7、10:页面上的「信任此工作区？」框与相关状态。条目编号 = 接口文件第 4 节编号。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { makeEnv, jsonEq, waitFor, sleep } from './helpers/env.mjs';
import {
  boot, addProjects, rowOf, selector, selectorTitle, dlgTitle, dlgBtn, pageText, compact, clickNewSession, expectDialog,
  expectNoDialogAndOpened, expectDialogGone, openSessionBySearch, UNTRUSTED_HINT,
} from './helpers/ui.mjs';

let env = null;
test.afterEach(async () => { if (env) { await env.cleanup(); env = null; } });
const sameBytes = (a, b, msg) => expect(Buffer.compare(a, b) === 0, msg).toBe(true);
/** 对照实验得出的、真实命令行自己在首次运行时写入 ~/.claude.json 的顶层键(与信任写入无关)。 */
const CLI_OWN_KEYS = ['firstStartTime', 'firstStartVersion', 'machineID', 'userID', 'seenNotifications', 'hasResetAutoModeOptInForDefaultOffer', 'migrationVersion', 'pluginUsage'];
/**
 * 后端启动后会自己起一次 stream-json 模式的命令行读能力目录,命令行在其中首次写入 pluginUsage(见 T02 的对照说明)。
 * 取「逐字节不变」的基准前先等这次写入落定;断言本身不放宽。
 */
async function settleCliOwnWrites() {
  expect(await waitFor(() => (env.claudeJsonObj() || {}).pluginUsage, 20_000), '先决条件:命令行自己的首次写入(pluginUsage)应已落定').toBeTruthy();
  await sleep(500);
}
/** 工作区 w 之后再登记一个「陪衬」工作区,使首页默认选中的是陪衬(w 的「新建会话」才有可观察的变化)。 */
async function setup(label, opts = {}, wsOpts = {}) {
  env = makeEnv(label, opts); env.warmUp();
  const w = env.ws(`w${label}`, wsOpts);
  const decoy = env.ws(`d${label}`, { plainOnly: true });
  return { w, decoy };
}
async function open(page, w, decoy) {
  await addProjects(env, w.dir, decoy.dir);
  await boot(page);
  expect(await selectorTitle(page), '先决条件:首页默认选中的应是陪衬工作区').toBe(decoy.dir);
}

test('T01 侧栏对未信任工作区点「新建会话」弹框显示该路径;点「取消」不新建会话、标记不出现、~/.claude.json 不变', async ({ page }) => {
  const { w, decoy } = await setup('01');
  await env.start();
  await open(page, w, decoy);
  await settleCliOwnWrites();
  const before = env.claudeJsonBytes();
  await clickNewSession(page, w.dir);
  await expectDialog(page);
  expect(await pageText(page), '框里应显示该工作区路径').toContain(compact(w.dir));
  await dlgBtn(page, '取消').click();
  await expectDialogGone(page);
  await sleep(800);
  expect(await selectorTitle(page), '取消后不应新建会话(首页选择仍是原来的)').toBe(decoy.dir);
  // 只看会话记录(*.jsonl):projects 目录下的 .cgui-meta.json 是夹具用 _addProject 登记工作区时写下的登记文件,不是会话记录
  expect(env.projectsFiles().filter((f) => f.endsWith('.jsonl')), '不应有会话记录(*.jsonl)').toEqual([]);
  expect(env.markersPresent()).toEqual([]);
  sameBytes(env.claudeJsonBytes(), before, '~/.claude.json 应逐字节不变');
});

test('T02 点「信任」:只写目标条目、命令行认可、发消息得到回复且钩子标记出现、重启后端后不再弹框', async ({ page }) => {
  const { w, decoy } = await setup('02');
  await env.start();
  await open(page, w, decoy);
  const before = env.claudeJsonObj();
  await clickNewSession(page, w.dir);
  await expectDialog(page);
  await dlgBtn(page, '信任').click();
  await expectDialogGone(page);
  await expect.poll(() => selectorTitle(page), { timeout: 15_000, message: '信任后应新建会话(首页选择指向该工作区)' }).toBe(w.dir);
  const after = env.claudeJsonObj();
  expect(after.projects[w.dir].hasTrustDialogAccepted, '信任记录应写入').toBe(true);
  // 排除项:projects[<键>](本次写入的那一项),以及真实命令行自己在首次运行时写入的顶层键 CLI_OWN_KEYS。
  // 依据(只用真实命令行 2.1.341、隔离家目录的对照实验):
  //  · 连续跑 `claude workspace-trust --json`:仅第 1 次改写文件,新增 firstStartTime、firstStartVersion、machineID、userID、seenNotifications、hasResetAutoModeOptInForDefaultOffer、migrationVersion;第 2 次起不再变。
  //  · 以 stream-json 模式起一次命令行(后端读能力目录时就是这样起的):首次新增 pluginUsage;`plugin list`、`mcp list`、`--version`、`--help` 与写入信任记录后再跑 workspace-trust 都不改文件。
  const strip = (o) => { const c = JSON.parse(JSON.stringify(o)); for (const k of CLI_OWN_KEYS) delete c[k]; if (c.projects) delete c.projects[w.dir]; return c; };
  const changedKeys = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((k) => !CLI_OWN_KEYS.includes(k) && k !== 'projects' && !jsonEq(before[k], after[k]));
  expect(changedKeys, `除 projects 与命令行自己维护的键之外,不应有顶层键变化;前后值:${JSON.stringify(changedKeys.map((k) => [k, before[k], after[k]]))};命令行调用记录:${JSON.stringify(env.callLines().map((l) => l.split('\t').slice(1).join(' @ ')))}`).toEqual([]);
  expect(jsonEq(strip(after), strip(before)), '除 projects[<键>] 与命令行自己维护的键之外,文件其余内容解析后应与原来相等').toBe(true);
  expect(env.nativeTrust(w.dir).trusted, '真实命令行应报告已信任').toBe(true);
  const t = await env.chat({ cwd: w.dir, prompt: `R249T02-${crypto.randomUUID()}`, clientTurnId: crypto.randomUUID() });
  expect(t.status, `发消息应 200,实际 ${t.status} ${t.text}`).toBe(200);
  expect(t.ok, `应得到回复:${t.text}`).toBe(true);
  expect(await waitFor(() => env.markersPresent().includes('hook'), 15_000), 'SessionStart 钩子标记应出现').toBeTruthy();
  await env.restart();
  await boot(page);
  await clickNewSession(page, w.dir);
  await expectNoDialogAndOpened(page, w.dir);
});

test('T03 git 子目录:框里说明属于哪个仓库;信任写入主仓根、子目录无条目;同仓库的工作树不再弹框', async ({ page }) => {
  const { decoy } = await setup('03', {}, { git: true, sub: 'pkg/app' });
  const g = env.ws('g03', { git: true, sub: 'pkg/app' });
  const wtDir = path.join(env.work, `g03-wt-${crypto.randomBytes(2).toString('hex')}`);
  env.git(g.dir, ['-c', 'core.fsmonitor=false', 'worktree', 'add', '-q', wtDir, '-b', `r249wt${crypto.randomBytes(2).toString('hex')}`]);
  const wt = fs.realpathSync(wtDir);
  env.clearMarkers();
  await env.start();
  await addProjects(env, g.sub, wt, decoy.dir);
  await boot(page);
  await clickNewSession(page, g.sub);
  await expectDialog(page);
  const txt = await pageText(page);
  expect(txt, '框里应说明属于哪个 git 仓库').toContain(compact(`此文件夹属于 git 仓库 ${g.dir}。`));
  expect(txt, '框里应显示子目录路径').toContain(compact(g.sub));
  await dlgBtn(page, '信任').click();
  await expectDialogGone(page);
  await expect.poll(() => (env.claudeJsonObj().projects || {})[g.dir] && env.claudeJsonObj().projects[g.dir].hasTrustDialogAccepted, { timeout: 15_000, message: '信任记录应写在主仓根' }).toBe(true);
  expect((env.claudeJsonObj().projects || {})[g.sub], '子目录不应有条目').toBeUndefined();
  await clickNewSession(page, wt);
  await expectNoDialogAndOpened(page, wt);
});

test('T04 ~/.claude.json 里预先有该工作区的信任记录:点「新建会话」不弹框,可直接发消息并得到回复', async ({ page }) => {
  const { w, decoy } = await setup('04');
  const j = env.claudeJsonObj(); j.projects[w.dir] = { hasTrustDialogAccepted: true };
  fs.writeFileSync(env.claudeJson, JSON.stringify(j, null, 2));
  await env.start();
  await open(page, w, decoy);
  await clickNewSession(page, w.dir);
  await expectNoDialogAndOpened(page, w.dir);
  const t = await env.chat({ cwd: w.dir, prompt: `R249T04-${crypto.randomUUID()}`, clientTurnId: crypto.randomUUID() });
  expect(t.status, `应 200,实际 ${t.status} ${t.text}`).toBe(200);
  expect(t.ok, `应得到回复:${t.text}`).toBe(true);
});

test('T05 「已用过」:首次启动前已有会话记录的工作区不弹框;首次启动之后才出现记录的工作区弹框', async ({ page }) => {
  env = makeEnv('05'); env.warmUp();
  const a = env.ws('a05', { plainOnly: true });
  const b = env.ws('b05', { plainOnly: true });
  env.seedSession(a.dir, 'R249T05A');
  await env.start();
  await addProjects(env, a.dir);
  await boot(page);
  await clickNewSession(page, a.dir);
  await expectNoDialogAndOpened(page, a.dir);
  await env.stop();
  env.seedSession(b.dir, 'R249T05B');
  await env.start();
  await addProjects(env, b.dir);
  await boot(page);
  await clickNewSession(page, b.dir);
  await expectDialog(page, '首次启动之后才出现记录的工作区应弹框');
});

test('T06 家目录:弹框写明本次运行有效、点信任后可发消息且 ~/.claude.json 不变;重启后端后再次弹框', async ({ page }) => {
  env = makeEnv('06'); env.warmUp();
  const decoy = env.ws('d06', { plainOnly: true });
  await env.start();
  await addProjects(env, env.home, decoy.dir);
  await boot(page);
  await clickNewSession(page, env.home);
  await expectDialog(page);
  expect(await pageText(page), '应写明家目录的特殊规则').toContain(compact('这是家目录。信任只在 CC-GUI 本次运行期间有效，不保存。'));
  await settleCliOwnWrites();
  const before = env.claudeJsonBytes();
  await dlgBtn(page, '信任').click();
  await expectDialogGone(page);
  await sleep(1000);
  sameBytes(env.claudeJsonBytes(), before, '点「信任」后 ~/.claude.json 应逐字节不变');
  const t = await env.chat({ cwd: env.home, prompt: `R249T06-${crypto.randomUUID()}`, clientTurnId: crypto.randomUUID() });
  expect(t.status, `家目录信任后发消息应 200,实际 ${t.status} ${t.text}`).toBe(200);
  expect(t.ok, `应得到回复:${t.text}`).toBe(true);
  await env.restart();
  await boot(page);
  await clickNewSession(page, env.home);
  await expectDialog(page, '重启后端后家目录应再次弹框');
});

test('T07 首页「选择工作区」与侧栏「添加工作区文件夹」选中未信任工作区都弹框;点「取消」后选择恢复、侧栏不新增', async ({ page }) => {
  const { w, decoy } = await setup('07');
  const extra = env.ws('x07', { plainOnly: true });
  await env.start();
  await open(page, w, decoy);
  await settleCliOwnWrites();
  const before = env.claudeJsonBytes();
  // 首页下拉
  await selector(page).click();
  await page.locator(`[role="option"][title="${w.dir}"]`).click();
  await expectDialog(page, '在首页下拉里选未信任的工作区应弹框');
  await dlgBtn(page, '取消').click();
  await expectDialogGone(page);
  await expect.poll(() => selectorTitle(page), { timeout: 10_000, message: '取消后选择应恢复原样' }).toBe(decoy.dir);
  // 侧栏「添加工作区文件夹」:系统文件选择器在浏览器里换成固定返回 extra 目录
  const pick = { ok: true, path: extra.dir, dir: extra.dir, directory: extra.dir, cwd: extra.dir, folder: extra.dir, cancelled: false };
  await page.route('**/api/pick-directory', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(pick) }));
  await page.locator('[data-cgui="add-project-btn"]').click();
  await expectDialog(page, '在侧栏添加未信任的文件夹应弹框');
  expect(await pageText(page)).toContain(compact(extra.dir));
  await dlgBtn(page, '取消').click();
  await expectDialogGone(page);
  await sleep(1200);
  await expect(rowOf(page, extra.dir), '取消后侧栏不应新增该工作区').toHaveCount(0);
  const projects = await env.http('GET', '/api/projects');
  expect(projects.text, '后端的工作区列表里也不应有它').not.toContain(extra.dir);
  sameBytes(env.claudeJsonBytes(), before, '~/.claude.json 应逐字节不变');
});

test('T10 未信任工作区里的已有会话可浏览;输入框上方有提示与「信任此工作区」按钮,信任后提示消失且可发送', async ({ page }) => {
  const { w, decoy } = await setup('10');
  await env.start();
  const mark = `R249T10${crypto.randomBytes(3).toString('hex')}`;
  env.seedSession(w.dir, mark);
  await addProjects(env, w.dir, decoy.dir);
  await boot(page);
  await openSessionBySearch(page, mark);
  await expect(page.getByText(`${mark} 旧回复`).first(), '历史消息应照常显示').toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(UNTRUSTED_HINT, { exact: true }).first(), '应显示未信任提示行').toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: '信任此工作区', exact: true }).click();
  await expectDialog(page);
  await dlgBtn(page, '信任').click();
  await expectDialogGone(page);
  await expect(page.getByText(UNTRUSTED_HINT, { exact: true }), '信任后提示行应消失').toHaveCount(0, { timeout: 15_000 });
  const box = page.locator('textarea:visible').last();
  await box.fill('R249T10 继续');
  const sent = page.waitForResponse((r) => r.request().method() === 'POST' && /\/api\/chat$/.test(new URL(r.url()).pathname), { timeout: 30_000 });
  await box.press('Enter');
  expect((await sent).status(), '信任后发送应被受理(200)').toBe(200);
});
