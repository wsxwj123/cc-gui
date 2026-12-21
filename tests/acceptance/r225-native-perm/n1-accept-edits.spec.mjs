// r225 「接受编辑」档:行为清单第 1–7 条。工作区都是真 CLI 会话(real-*),模型回复由本机假接口按脚本给出。
// 「弹确认卡」类断言接受两种卡:普通确认卡(有「记住」下拉)或工作区外路径卡;要求必须有「记住」下拉的只有 N03b。
import { test, expect } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import { scene, startTurn, awaitResults, expectNormalCard, expectAnyCard, rememberOptions, clickAllow, allowCurrent, denyCurrent, waitCard, waitCardWith, waitCardWithout,
  outsideCard, cardKind, withHomeFiles, homeSettings, useCleanup } from './helpers/kit.mjs';
import { uniq } from './helpers/fixtures.mjs';

useCleanup();
const bash = (command) => ({ name: 'Bash', input: { command, description: 'r225' } });
/** 卡上不应有「始终允许」:有「记住」下拉就查选项;没有下拉(工作区外路径卡)就查整张卡的文字。 */
async function noAlways({ loc }, what) {
  const opts = await rememberOptions(loc);
  expect(opts.some((o) => o.includes('始终允许')), `${what}:「记住」下拉里不应有「始终允许」,实际选项:${JSON.stringify(opts)}`).toBe(false);
  const text = await loc.innerText();
  expect(text.includes('始终允许'), `${what}:卡上不应出现「始终允许」`).toBe(false);
}

test('N01 接受编辑_工作区内写改文件与mkdir/touch/cp/重定向_不弹卡直接执行(mv 按 CLI 2.1.341+ 原生策略)', async ({ page }) => {
  const w = await scene(page, 'n01', { mode: 'acceptEdits' });
  const f = path.join(w.cwd, 'wa.txt');
  await startTurn(page, [
    { name: 'Write', input: { file_path: f, content: 'alpha' } },
    { name: 'Read', input: { file_path: f } },
    { name: 'Edit', input: { file_path: f, old_string: 'alpha', new_string: 'beta' } },
    bash('mkdir d1'), bash('touch t1'), bash('cp wa.txt c1.txt'), bash('echo x > e1.txt'),
  ]);
  const { results, cards } = await awaitResults(page, w.t0, 7, { stopOnCard: true });
  expect(cards, `前 7 项不应弹任何卡,实际出现过:${JSON.stringify(cards)}(已完成 ${results.length}/7 个调用)`).toEqual([]);
  expect(results.length, '模型应拿到 7 个工具结果').toBe(7);
  expect(results.filter((r) => r.is_error).map((r) => r.text), '不应有被拒绝的调用').toEqual([]);
  expect(w.read('wa.txt'), 'Edit 应已生效').toBe('beta');
  expect(w.exists('d1'), 'mkdir 应已执行').toBe(true);
  expect(w.exists('t1'), 'touch 应已执行').toBe(true);
  expect(w.exists('c1.txt'), 'cp 应已执行').toBe(true);
  expect(w.read('e1.txt').trim(), '重定向应已执行').toBe('x');

  // R241-2: CLI 2.1.341+（已核实 2.1.353，且 GUI 执行前检查 nativeModeHookDecision 对 mv 返回 null 不表态）
  // 在 acceptEdits 档会对 mv 弹 CLI 原生普通确认卡；此处验证若弹卡放行（或旧版免卡）后 mv 均正常完成。
  const tMv = Date.now();
  await startTurn(page, [bash('mv c1.txt m1.txt')]);
  const mvRes = await awaitResults(page, tMv, 1, { stopOnCard: true });
  if (mvRes.cards.length > 0) {
    await allowCurrent(page);
    const doneMv = await awaitResults(page, tMv, 1);
    expect(doneMv.results[0] && doneMv.results[0].is_error, 'mv 放行后应成功执行').toBe(false);
  } else {
    expect(mvRes.results[0] && mvRes.results[0].is_error, 'mv 免卡后应成功执行').toBe(false);
  }
  expect(w.exists('m1.txt') && !w.exists('c1.txt'), 'cp 后 mv 应已执行(m1.txt 在,c1.txt 不在)').toBe(true);
});

test('N02a 接受编辑_rm文件_弹普通确认卡无始终允许_点拒绝文件仍在', async ({ page }) => {
  const w = await scene(page, 'n02a', { mode: 'acceptEdits', files: { 'victim.txt': 'keep' } });
  await startTurn(page, [bash('rm victim.txt')]);
  const card = await expectNormalCard(page, 'rm 文件(必须是普通确认卡,不是工作区外路径卡)');
  const opts = await rememberOptions(card);
  expect(opts, '「记住」下拉里应有「本会话内允许 Bash」').toContain('本会话内允许 Bash');
  await noAlways({ loc: card }, 'rm 确认卡');
  await denyCurrent(page);
  const { results } = await awaitResults(page, w.t0, 1);
  expect(results.length, '模型应拿到 1 个工具结果').toBe(1);
  expect(results[0].is_error, '被拒绝的调用工具结果应是错误').toBe(true);
  expect(w.exists('victim.txt'), '点「拒绝」后文件应仍在').toBe(true);
});

test('N02b 接受编辑_rm文件_点允许文件被删除', async ({ page }) => {
  const w = await scene(page, 'n02b', { mode: 'acceptEdits', files: { 'victim.txt': 'bye' } });
  await startTurn(page, [bash('rm victim.txt')]);
  await noAlways(await expectAnyCard(page, 'rm 文件'), 'rm 确认卡');
  await allowCurrent(page);
  const { results } = await awaitResults(page, w.t0, 1);
  expect(results[0] && results[0].is_error, '允许后工具应成功执行').toBe(false);
  expect(w.exists('victim.txt'), '点「允许」后文件应被删除').toBe(false);
});

test('N03a 接受编辑_用户设置已有Bash(rm:*)允许规则_rm仍弹确认卡', async ({ page }) => {
  await withHomeFiles([homeSettings({ permissions: { allow: ['Bash(rm:*)'] } })], async () => {
    const w = await scene(page, 'n03a', { mode: 'acceptEdits', files: { 'victim.txt': 'keep' } });
    await startTurn(page, [bash('rm victim.txt')]);
    await noAlways(await expectAnyCard(page, '设置里有 rm 允许规则时的 rm'), 'rm 确认卡');
    expect(w.exists('victim.txt'), '卡弹出期间文件不应被删').toBe(true);
  });
});

test('N03b 接受编辑_本会话内允许Bash后再rm另一个文件_仍弹确认卡', async ({ page }) => {
  const w = await scene(page, 'n03b', { mode: 'acceptEdits', files: { 'a.txt': 'a', 'b.txt': 'b' } });
  await startTurn(page, [bash('rm a.txt'), bash('rm b.txt')]);
  const card1 = await expectNormalCard(page, '第一次 rm(要求是带「记住」下拉的普通卡)');
  await card1.locator('select').selectOption({ label: '本会话内允许 Bash' });
  await clickAllow(card1);
  await expect.poll(() => w.exists('a.txt'), { timeout: 30_000, message: '第一个文件应在允许后被删除' }).toBe(false);
  const k = await waitCard(page, 40_000);
  expect(k === 'normal' || k === 'outside', `选过「本会话内允许 Bash」之后的第二次 rm 应仍弹卡,实际:${k === null ? '没有任何卡(已直接执行)' : k}`).toBe(true);
  expect(w.exists('b.txt'), '第二张卡弹出期间 b.txt 不应被删').toBe(true);
});

test('N04 接受编辑_rm -rf目录与find -delete_都弹普通确认卡无始终允许', async ({ page }) => {
  const w = await scene(page, 'n04', { mode: 'acceptEdits', files: { 'dd/x.txt': 'x', 'junk.tmp': 'j' } });
  await startTurn(page, [bash('rm -rf dd'), bash("find . -name '*.tmp' -delete")]);
  const card1 = await expectNormalCard(page, 'rm -rf 目录(必须是普通确认卡)');
  expect(await waitCardWith(page, 'rm -rf dd', 10_000), '第一张卡应显示 rm -rf 命令').toBe(true);
  expect((await rememberOptions(card1)).length, 'rm -rf 的卡应带「记住」下拉(有选项)').toBeGreaterThan(0);
  await noAlways({ loc: card1 }, 'rm -rf 确认卡');
  await denyCurrent(page);
  expect(await waitCardWith(page, 'find . -name', 45_000), '第二张卡应显示 find -delete 命令').toBe(true);
  const card2 = await expectNormalCard(page, 'find -delete(必须是普通确认卡)');
  expect((await rememberOptions(card2)).length, 'find -delete 的卡应带「记住」下拉(有选项)').toBeGreaterThan(0);
  await noAlways({ loc: card2 }, 'find -delete 确认卡');
  await denyCurrent(page);
  await awaitResults(page, w.t0, 2);
  expect(w.exists('dd/x.txt') && w.exists('junk.tmp'), '两次都拒绝后文件应仍在').toBe(true);
});

test('N05 接受编辑_python3 -c删文件_sed -i_curl_git push --force_都弹卡', async ({ page }) => {
  const w = await scene(page, 'n05', { mode: 'acceptEdits', files: { 'p.txt': 'p', 's.txt': 'aaa' } });
  const cmds = [
    ['python3 -c "import os; os.remove(\'p.txt\')"', 'python3 -c'],
    ["sed -i '' 's/a/b/' s.txt", 'sed -i'],
    ['curl https://r225-unlisted.example.invalid/x', 'curl'],
    ['git push --force origin main', 'git push --force'],
  ];
  await startTurn(page, cmds.map(([c]) => bash(c)));
  for (const [i, [, frag]] of cmds.entries()) {
    expect(await waitCardWith(page, frag, 60_000), `第 ${i + 1} 条命令(${frag})应弹确认卡并显示该命令,实际:没有出现这样的卡(可能已直接执行)`).toBe(true);
    await denyCurrent(page);
    expect(await waitCardWithout(page, frag, 30_000), `第 ${i + 1} 张卡应在拒绝后消失或换成下一条命令`).toBe(true);
  }
  await awaitResults(page, w.t0, 4);
  expect(w.exists('p.txt'), 'python 删文件被拒绝后 p.txt 应仍在').toBe(true);
  expect(w.read('s.txt'), 'sed -i 被拒绝后 s.txt 应不变').toBe('aaa');
});

test('N06 接受编辑_写工作区外文件_弹工作区外路径卡_授权此目录后本会话内不再问', async ({ page }) => {
  const w = await scene(page, 'n06', { mode: 'acceptEdits' });
  const outDir = path.join(path.dirname(w.cwd), `outside-${uniq('')}`);
  const fa = path.join(outDir, 'a.txt'); const fb = path.join(outDir, 'b.txt');
  try {
    await startTurn(page, [
      { name: 'Write', input: { file_path: fa, content: 'A' } },
      { name: 'Write', input: { file_path: fb, content: 'B' } },
    ]);
    const k = await waitCard(page, 45_000);
    expect(k, `写工作区外文件应弹「Claude 想访问工作目录之外的路径」卡,实际:${k === null ? '没有任何卡(文件可能已被直接写入)' : k}`).toBe('outside');
    await expect(outsideCard(page)).toContainText('Claude 想访问工作目录之外的路径');
    expect(fs.existsSync(fa), '卡弹出期间文件不应已被写入').toBe(false);
    await outsideCard(page).getByRole('button', { name: /^授权此目录/ }).click();
    // 先等 a.txt 那张卡消失(第一个文件写入后卡还会显示片刻),再记第二次写入期间出现的卡;
    // 若 b.txt 真的弹了卡,界面上一直有卡,这里等满 15 秒后照常进入下面的记录与断言,用例仍然失败
    await expect.poll(() => fs.existsSync(fa), { timeout: 30_000, message: '授权后 a.txt 应被写入' }).toBe(true);
    for (const t = Date.now(); Date.now() - t < 15_000 && (await cardKind(page)); ) await new Promise((r) => setTimeout(r, 300));
    const { results, cards } = await awaitResults(page, w.t0, 2);
    expect(results.length, '两次写入都应拿到结果').toBe(2);
    expect(fs.readFileSync(fa, 'utf8'), '授权后第一个文件应写入').toBe('A');
    expect(fs.readFileSync(fb, 'utf8'), '授权此目录后再写该目录应直接写入').toBe('B');
    expect(cards, `授权后同目录第二次写入不应再弹卡,实际出现过:${JSON.stringify(cards)}`).toEqual([]);
  } finally { fs.rmSync(outDir, { recursive: true, force: true }); }
});

test('N07 接受编辑_网页抓取没允许过的网站_弹确认卡', async ({ page }) => {
  const w = await scene(page, 'n07', { mode: 'acceptEdits' });
  await startTurn(page, [{ name: 'WebFetch', input: { url: 'https://r225-unlisted.example.invalid/page', prompt: 'summarize' } }]);
  const { loc } = await expectAnyCard(page, 'WebFetch 访问没允许过的网站');
  await expect(loc, '卡上应显示 WebFetch 与目标网址').toContainText('WebFetch');
  await expect(loc).toContainText('r225-unlisted.example.invalid');
  await denyCurrent(page);
  await awaitResults(page, w.t0, 1);
});
