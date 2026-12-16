// 行为 5:等待已递增到 30 秒后释放 P 让后端起来,运行不足 30 秒时在设置里点「重启 / 应用绑定」
// → 提示行 `code 0 after <N>s — relaunching in 1s…`,页面在约 20 秒内自动刷新并恢复可用。
// 「点按钮」用页面内 fetch('/api/restart')(与设置里的按钮同一个对外接口)触发;页面是否刷新用页面内标记是否丢失判定。
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { withWorld, runOccupied } from './helpers.mjs';

test('行为5:递增到 30 秒后后端起来、运行不足 30 秒点重启,等 1 秒、N<30、页面 20 秒内自动刷新', { timeout: 280_000 }, async () => {
  await withWorld('t05', async (w) => {
    const prompts = await runOccupied(w, 6, 200_000);
    assert.ok(prompts.length >= 6 && prompts[5].d === 30, `应先走到 D=30 的等待,实际 D 序列 ${prompts.map((p) => p.d).join(',') || '(无新格式提示行)'}`);
    await w.occupier.close();
    w.occupier = null;
    assert.ok(await w.waitHttp200(60_000), '释放端口后后端应在 60 秒内起来');
    w.backendPid();
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.goto(`${w.base}/`, { waitUntil: 'load' });
      await page.evaluate(() => { window.__r248Marker = 1; });
      const before = w.prompts().length;
      const tRestart = Date.now();
      await page.evaluate(() => { fetch('/api/restart', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => {}); });
      const after = await w.waitPrompts(before + 1, 20_000, 20_000);
      assert.equal(after.length, before + 1, `点重启后应出现一条新提示行,实际新增 ${after.length - before} 条`);
      const p = after[before];
      assert.equal(p.code, 0, `退出码应为 0,实际原文 ${p.raw}`);
      assert.ok(p.n !== null && p.n < 30, `运行不足 30 秒,N 应 <30,实际原文 ${p.raw}`);
      assert.equal(p.d, 1, `等待应为 1 秒(递增序列已复位),实际原文 ${p.raw}`);
      await page.waitForFunction(() => window.__r248Marker === undefined, null, { timeout: 20_000 })
        .catch(() => { throw new Error(`点重启后 20 秒内页面没有自动刷新(页面标记仍在,已过 ${((Date.now() - tRestart) / 1000).toFixed(1)}s)`); });
      assert.ok(await w.waitHttp200(20_000), '重启后页面应恢复可用(返回 200)');
      const status = await page.evaluate(() => fetch('/api/health').then((r) => r.status).catch(() => -1));
      assert.equal(status, 200, '刷新后的页面访问 /api/health 应为 200');
    } finally {
      await browser.close();
    }
  });
});
