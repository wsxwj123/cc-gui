// 行为 8:首次运行且 P 空闲 → 默认浏览器打开一次;此后任何一次重启(含后端起来不足 30 秒就被 kill -9、按 1/2/4 秒递增等待后的重启)都不再打开浏览器。
// 「打开浏览器」由 PATH 最前面的假 open 记录,不会真的打开。
import test from 'node:test';
import assert from 'node:assert/strict';
import { withWorld, occupyWithRetry, sleep } from './helpers.mjs';

test('行为8:首次启动只开一次浏览器,被 kill -9 后经过递增等待再重启也不再开', { timeout: 200_000 }, async () => {
  await withWorld('t08', async (w) => {
    w.start();
    assert.ok(await w.waitHttp200(60_000), '端口空闲时后端应在 60 秒内起来');
    const pid = await w.waitBackendPid(5_000);
    assert.ok(pid > 0, 'P 上应有后端监听进程');
    for (let i = 0; i < 100 && w.openCalls().length === 0; i += 1) await sleep(100);
    assert.equal(w.openCalls().length, 1, `首次启动应打开浏览器恰好 1 次,实际 ${w.openCalls().length} 次:${JSON.stringify(w.openCalls())}`);

    process.kill(pid, 'SIGKILL'); // kill -9:退出码 137,运行不足 30 秒 → 等待 1、2、4 秒递增(用 SIGTERM 后端以 0 退出,等待复位为 1,得不到递增)
    w.occupier = await occupyWithRetry(w.port, 3_000);
    const during = await w.waitPrompts(3, 40_000, 40_000);
    assert.ok(during.length >= 3 && during.slice(0, 3).map((p) => p.d).join(',') === '1,2,4', `应先经历 1,2,4 秒的递增等待,实际 ${during.map((p) => p.d).join(',')}`);
    assert.deepEqual(during.slice(0, 3).map((p) => p.code), [137, 1, 1], `三条提示行的退出码应依次为 137(被 kill -9)、1、1(端口被占),实际 ${during.slice(0, 3).map((p) => p.code).join(',')}`);
    await w.occupier.close();
    w.occupier = null;
    assert.ok(await w.waitHttp200(40_000), '释放端口后后端应在 40 秒内重新起来');
    await sleep(4_000);
    assert.equal(w.openCalls().length, 1, `重启(含递增等待后的重启)不应再打开浏览器,实际累计 ${w.openCalls().length} 次:${JSON.stringify(w.openCalls())}`);
  });
});
