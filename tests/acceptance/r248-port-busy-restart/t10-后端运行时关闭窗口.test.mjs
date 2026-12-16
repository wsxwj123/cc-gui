// 行为 10:macOS 上在后端运行时关闭终端窗口 → 后端随之结束,P 上无监听进程。
// 关闭终端窗口时内核对前台进程组发 SIGHUP;这里对守护脚本的进程组发 SIGHUP 模拟,并观察超过一个重试间隔,确认脚本没有把后端重新拉起。
import test from 'node:test';
import assert from 'node:assert/strict';
import { withWorld, listenerPids, sleep } from './helpers.mjs';

test('行为10:后端运行时关闭窗口(SIGHUP),后端结束且几秒后仍没有被重新拉起', { timeout: 120_000 }, async () => {
  await withWorld('t10', async (w) => {
    w.start();
    assert.ok(await w.waitHttp200(60_000), '端口空闲时后端应在 60 秒内起来');
    assert.ok((await w.waitBackendPid(5_000)) > 0, 'P 上应有后端监听进程');
    process.kill(-w.guard.pgid, 'SIGHUP');
    for (let i = 0; i < 80 && (listenerPids(w.port).length || !w.guard.exited); i += 1) await sleep(100);
    assert.deepEqual(listenerPids(w.port), [], '关闭窗口后 8 秒内 P 上应没有监听进程');
    assert.ok(w.guard.exited, '关闭窗口后守护脚本应已结束');
    await sleep(4_000); // 超过「1 秒等待 + 启动」,确认没有被重新拉起
    assert.deepEqual(listenerPids(w.port), [], '关闭窗口 4 秒之后 P 上仍不应有监听进程(后端不应被重新拉起)');
  });
});
