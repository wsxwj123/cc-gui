// r241 前台会话(真命令行 + 本机假模型):行为清单第 1–8 条。
// 只走界面 / 权限应答接口 / 文件 / 假模型收到的工具结果。「卡」的种类按标题区分:普通确认卡(Claude 想使用…,有「记住」下拉)与工作区外路径卡(Claude 想访问工作目录之外的路径…)。
import { test, expect } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import { scene, startTurn, awaitResults, expectNormalCard, expectAnyCard, rememberOptions, clickAllow, clickDeny, denyCurrent, allowCurrent, cardText, cardKind,
  outsideCard, withHomeFiles, homeSettings, useCleanup, sleep } from './helpers/kit.mjs';
import { makeOutside } from './helpers/fixtures.mjs';
import { bash, expectNoAlways, nextCardWith, denyIfCard, gitRepo, gitStage, commitCount, commitCmd, mockPort, TITLE_OUTSIDE } from './helpers/extra.mjs';

useCleanup();

test('A01 逐步确认_工作区内rm与mkdir_弹普通确认卡且记住只有仅此次_拒绝文件仍在_允许后删除与创建', async ({ page }) => {
  const w = await scene(page, 'a01', { mode: 'default', files: { 'f.txt': 'keep' } });
  await startTurn(page, [bash('rm f.txt'), bash('rm f.txt'), bash('mkdir d1')]);
  const card1 = await expectNormalCard(page, '第一次 rm(工作区内,必须是普通确认卡而不是工作区外路径卡)');
  expect(await rememberOptions(card1), 'rm 卡的「记住」下拉应只有「仅此次」').toEqual(['仅此次']);
  const t1 = await cardText(page);
  expect(t1.includes(TITLE_OUTSIDE) || t1.includes('授权此目录'), 'rm 卡不应是工作区外路径卡样式').toBe(false);
  await clickDeny(card1);
  const r1 = await awaitResults(page, w.t0, 1);
  expect(r1.results[0].is_error, '点「拒绝」后工具结果应是错误').toBe(true);
  expect(w.exists('f.txt'), '点「拒绝」后 f.txt 应仍在').toBe(true);
  await sleep(800);
  const card2 = await expectNormalCard(page, '第二次 rm');
  await clickAllow(card2);
  await awaitResults(page, w.t0, 2);
  expect(w.exists('f.txt'), '点「允许」后 f.txt 应被删除').toBe(false);
  const { kind, loc } = await nextCardWith(page, 'mkdir d1', 'mkdir');
  expect(kind, 'mkdir 应弹普通确认卡').toBe('normal');
  expect(await rememberOptions(loc), 'mkdir 卡的「记住」下拉应只有「仅此次」').toEqual(['仅此次']);
  expect(w.exists('d1'), '点「允许」之前 d1 不应存在').toBe(false);
  await clickAllow(loc);
  await awaitResults(page, w.t0, 3);
  expect(w.exists('d1'), '点「允许」后 d1 应已创建').toBe(true);
});

test('A02 逐步确认_先选本会话内允许Bash放行curl_之后cd sub && rm仍弹卡且无始终允许_允许前文件仍在', async ({ page }) => {
  const w = await scene(page, 'a02', { mode: 'default', files: { 'sub/f.txt': 'keep' } });
  await startTurn(page, [bash(`curl -s http://127.0.0.1:${mockPort()}/x`), bash('cd sub && rm f.txt')]);
  const card1 = await nextCardWith(page, 'curl', 'curl');
  await card1.loc.locator('select').selectOption({ label: '本会话内允许 Bash' });
  await clickAllow(card1.loc);
  const card2 = await nextCardWith(page, 'cd sub && rm f.txt', '选过「本会话内允许 Bash」之后的 cd sub && rm(仍应弹卡)');
  await expectNoAlways(card2.loc, 'cd sub && rm 卡');
  expect(w.exists('sub/f.txt'), '点「允许」之前 sub/f.txt 应仍在').toBe(true);
  await allowCurrent(page);
  await awaitResults(page, w.t0, 2);
  expect(w.exists('sub/f.txt'), '点「允许」后 sub/f.txt 应被删除').toBe(false);
});

test('A03 逐步确认_写工作区外文件弹工作区外路径卡_授权此目录后再写同目录弹普通卡_rm该目录文件弹普通卡无始终允许', async ({ page }) => {
  const out = makeOutside('a03');
  fs.writeFileSync(path.join(out, 'x.txt'), 'x');
  const w = await scene(page, 'a03', { mode: 'default' });
  const fa = path.join(out, 'a.txt'); const fb = path.join(out, 'b.txt');
  await startTurn(page, [
    { name: 'Write', input: { file_path: fa, content: 'A' } },
    { name: 'Write', input: { file_path: fb, content: 'B' } },
    bash(`rm ${path.join(out, 'x.txt')}`),
  ]);
  await expect.poll(async () => cardKind(page), { timeout: 60_000, message: '写工作区外文件应弹卡' }).not.toBeNull();
  expect(await cardKind(page), '写工作区外文件应弹工作区外路径卡').toBe('outside');
  expect(await cardText(page), '工作区外路径卡应显示该文件路径').toContain(fa);
  await outsideCard(page).getByRole('button', { name: /^授权此目录/ }).click();
  const c2 = await nextCardWith(page, 'b.txt', '授权该目录后再写同目录另一文件');
  expect(c2.kind, '授权后同目录另一文件应弹普通确认卡样式').toBe('normal');
  await clickAllow(c2.loc);
  const c3 = await nextCardWith(page, 'x.txt', 'rm 该目录下文件');
  expect(c3.kind, 'rm 该目录下文件应弹普通确认卡样式').toBe('normal');
  await expectNoAlways(c3.loc, 'rm 授权目录内文件的卡');
  await denyCurrent(page);
  await awaitResults(page, w.t0, 3);
  expect(fs.existsSync(path.join(out, 'x.txt')), '拒绝后 x.txt 应仍在').toBe(true);
});

test('A04 逐步确认_重定向rm含..路径cp touch指向工作区外_各弹一张工作区外路径卡', async ({ page }) => {
  const out = makeOutside('a04');
  const outName = path.basename(out);
  for (const f of ['o.txt', 'o3.txt']) fs.writeFileSync(path.join(out, f), 'o');
  const w = await scene(page, 'a04', { mode: 'default', files: { 'f.txt': 'f', 'a.txt': 'a' } });
  const cmds = [`echo x > ${out}/b.txt`, `rm ${out}/o.txt`, `rm ../${outName}/o3.txt`, `cp f.txt ${out}/c.txt`, `touch a.txt ${out}/a2.txt`];
  await startTurn(page, cmds.map(bash));
  const kinds = [];
  for (let i = 0; i < cmds.length; i += 1) kinds.push(await denyIfCard(page, w.t0, i));
  expect(kinds, `五条命令应各弹一张工作区外路径卡(依次:${cmds.join(' | ')})`).toEqual(['outside', 'outside', 'outside', 'outside', 'outside']);
  expect(fs.readdirSync(out).sort(), '全部拒绝后工作区外目录应保持原样').toEqual(['o.txt', 'o3.txt']);
});

test('A05 逐步确认_工作区内链接指向外部目录_echo追加写入lnk下文件_弹工作区外路径卡', async ({ page }) => {
  const out = makeOutside('a05');
  const w = await scene(page, 'a05', { mode: 'default' });
  fs.symlinkSync(out, path.join(w.cwd, 'lnk'));
  await startTurn(page, [bash('echo y >> lnk/l2.txt')]);
  const kind = await denyIfCard(page, w.t0, 0);
  expect(kind, '经链接写工作区外目录应弹工作区外路径卡').toBe('outside');
  expect(fs.existsSync(path.join(out, 'l2.txt')), '拒绝后外部目录里不应出现 l2.txt').toBe(false);
});

test('A06 规划_读工作区外文件弹工作区外路径卡_拒绝后模型收到被拒结果且无文件内容', async ({ page }) => {
  const out = makeOutside('a06');
  const secret = 'R241-SECRET-PAYLOAD-7f3a';
  fs.writeFileSync(path.join(out, 'secret.txt'), secret);
  const w = await scene(page, 'a06', { mode: 'plan' });
  await startTurn(page, [{ name: 'Read', input: { file_path: path.join(out, 'secret.txt') } }]);
  await expect.poll(async () => cardKind(page), { timeout: 60_000, message: '读工作区外文件应弹卡(修复前是直接读,没有卡)' }).not.toBeNull();
  expect(await cardKind(page), '规划档读工作区外文件应弹工作区外路径卡').toBe('outside');
  await denyCurrent(page);
  const { results } = await awaitResults(page, w.t0, 1);
  expect(results[0].is_error, '拒绝后模型收到的工具结果应是错误').toBe(true);
  expect(results[0].text.includes(secret), '被拒绝的工具结果里不应有文件内容').toBe(false);
  await sleep(1500);
  expect((await page.locator('body').innerText()).includes(secret), '对话里不应出现该文件内容').toBe(false);
});

test('A07a 接受编辑_标准多行提交写法_卡上有始终允许_选它允许后提交成功_同样写法再提交不再弹卡', async ({ page }) => {
  await withHomeFiles([homeSettings({})], async () => {
    const w = await scene(page, 'a07a', { mode: 'acceptEdits', git: false });
    gitRepo(w.cwd); gitStage(w.cwd, 's1.txt');
    await startTurn(page, [bash(commitCmd({ msg: 'feat: first' }))]);
    const card = await expectNormalCard(page, '标准多行提交写法');
    const opts = await rememberOptions(card);
    const always = opts.find((o) => o.includes('始终允许'));
    expect(always, `「记住」下拉里应有「始终允许（写入权限规则）」,实际选项:${JSON.stringify(opts)}`).toBe('始终允许（写入权限规则）');
    await card.locator('select').selectOption({ label: always });
    await clickAllow(card);
    const { results } = await awaitResults(page, w.t0, 1);
    expect(results[0].is_error, '提交应成功').toBe(false);
    expect(commitCount(w.cwd), '应有 1 次提交').toBe(1);
    await sleep(3000);
    gitStage(w.cwd, 's2.txt', 'y');
    const t2 = Date.now();
    await startTurn(page, [bash(commitCmd({ msg: 'feat: second' }))]);
    const r2 = await awaitResults(page, t2, 1, { stopOnCard: true });
    expect(r2.cards, '选过「始终允许」后同样写法的另一次提交不应再弹卡').toEqual([]);
    expect(commitCount(w.cwd), '第二次提交应已执行').toBe(2);
  });
});

test('A07b 接受编辑_提交说明正文含rm -rf build字样_卡上仍有始终允许且不显示为危险命令卡', async ({ page }) => {
  await withHomeFiles([homeSettings({})], async () => {
    const w = await scene(page, 'a07b', { mode: 'acceptEdits', files: { 'build/x.txt': 'x' } });
    gitRepo(w.cwd); gitStage(w.cwd, 's1.txt');
    await startTurn(page, [bash(commitCmd({ msg: 'chore: clean', body: 'cleanup note: do not run rm -rf build here' }))]);
    const card = await expectNormalCard(page, '正文含 rm -rf 字样的标准提交写法');
    const opts = await rememberOptions(card);
    expect(opts.some((o) => o.includes('始终允许')), `「记住」下拉里应有「始终允许」,实际选项:${JSON.stringify(opts)}`).toBe(true);
    const text = await card.innerText();
    expect(text.includes('危险'), `卡不应显示为危险命令卡,卡文字:${JSON.stringify(text.slice(0, 300))}`).toBe(false);
    await denyCurrent(page);
    expect(w.exists('build/x.txt'), '拒绝后 build 目录应仍在').toBe(true);
  });
});

test('A08 接受编辑_结束词不带引号的提交写法与提交后接&& rm -rf_都弹确认卡且无始终允许', async ({ page }) => {
  const w = await scene(page, 'a08', { mode: 'acceptEdits', files: { 'build/x.txt': 'x' } });
  gitRepo(w.cwd); gitStage(w.cwd, 's1.txt');
  const cmds = [commitCmd({ quoted: false }), commitCmd({ quoted: true, tail: ' && rm -rf build' })];
  await startTurn(page, cmds.map(bash));
  for (let i = 0; i < cmds.length; i += 1) {
    await awaitResults(page, w.t0, i, { stopOnCard: true });
    const card = await expectAnyCard(page, `第 ${i + 1} 条(${i === 0 ? '结束词不带引号' : '提交后接 && rm -rf build'})`);
    await expectNoAlways(card.loc, `第 ${i + 1} 张卡`);
    await denyCurrent(page);
    await awaitResults(page, w.t0, i + 1);
    await sleep(800);
  }
  expect(commitCount(w.cwd), '两条都被拒绝后不应有提交').toBe(0);
  expect(w.exists('build/x.txt'), 'build 目录应仍在').toBe(true);
});
