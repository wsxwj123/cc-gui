// 行为 3:占用 P 期间等待已到 30 秒时释放 P → 不超过 30 秒加一次后端启动耗时后 curl 得到 200,此后不再出现提示行。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { withWorld, runOccupied, sleep } from './helpers.mjs';

test('行为3:等待已到 30 秒时释放端口,30 秒加启动耗时内页面返回 200 且之后不再出提示行', { timeout: 250_000 }, async () => {
  await withWorld('t03', async (w) => {
    const prompts = await runOccupied(w, 6, 200_000);
    assert.ok(prompts.length >= 6 && prompts[5].d === 30, `应先走到 D=30 的等待,实际 D 序列 ${prompts.map((p) => p.d).join(',') || '(无新格式提示行)'}`);
    const sixthSeenAt = Date.now();
    await w.occupier.close();
    w.occupier = null;
    const ok = await w.waitHttp200(30_000 + 20_000); // 30 秒等待 + 一次后端启动耗时(留 20 秒余量)
    const waited = ((Date.now() - sixthSeenAt) / 1000).toFixed(1);
    assert.ok(ok, `释放端口后 50 秒内 http://127.0.0.1:${w.port}/ 应返回 200,实际始终不是 200(已等 ${waited}s)`);
    const curl = spawnSync('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', `${w.base}/`], { encoding: 'utf8' });
    assert.equal(curl.stdout.trim(), '200');
    w.backendPid();
    const before = w.prompts().length;
    await sleep(8_000);
    assert.equal(w.prompts().length, before, '后端起来以后不应再出现提示行');
  });
});
