// 行为 6:等待已递增到 30 秒后,释放 P 让后端起来并运行满 30 秒,kill -9 它并在 1 秒内重新占用 P
// → 随后各条提示行的 D 依次为 1、1、2、4(第一条 C=137,其后端口被占 C=1),没有直接从 30 继续。
import test from 'node:test';
import assert from 'node:assert/strict';
import { withWorld, runOccupied, occupyWithRetry, sleep } from './helpers.mjs';

test('行为6:运行满 30 秒后被 kill -9 再遇端口被占,等待从 1 重新递增(1,1,2,4)而不是接着 30', { timeout: 330_000 }, async () => {
  await withWorld('t06', async (w) => {
    const prompts = await runOccupied(w, 6, 200_000);
    assert.ok(prompts.length >= 6 && prompts[5].d === 30, `应先走到 D=30 的等待,实际 D 序列 ${prompts.map((p) => p.d).join(',') || '(无新格式提示行)'}`);
    await w.occupier.close();
    w.occupier = null;
    assert.ok(await w.waitHttp200(60_000), '释放端口后后端应在 60 秒内起来');
    const tHealthy = Date.now();
    const pid = await w.waitBackendPid(5_000);
    assert.ok(pid > 0, 'P 上应有后端监听进程');
    while (Date.now() - tHealthy < 32_000) await sleep(500);
    const baseline = w.prompts().length;
    process.kill(pid, 'SIGKILL'); // kill -9:退出码 137
    w.occupier = await occupyWithRetry(w.port, 3_000); // 后端一退出就抢占 P,须赶在 1 秒等待结束之前
    const all = await w.waitPrompts(baseline + 4, 60_000, 60_000);
    const mine = all.slice(baseline, baseline + 4);
    assert.equal(mine.length, 4, `kill 之后应至少再出现 4 条提示行,实际 ${mine.length} 条`);
    assert.deepEqual(mine.map((p) => p.d), [1, 1, 2, 4], `kill 之后提示行 D 序列,实际 ${mine.map((p) => p.d).join(',')}`);
    assert.deepEqual(mine.map((p) => p.code), [137, 1, 1, 1], `kill 之后提示行 C 序列,实际 ${mine.map((p) => p.code).join(',')}`);
  });
});
