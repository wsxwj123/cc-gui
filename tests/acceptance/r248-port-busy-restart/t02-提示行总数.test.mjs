// 行为 2(按比例缩短):占用 P 持续 10 分钟 → 提示行不超过 25 行。
// 本机测试缩短为 130 秒窗口:按 1,2,4,8,16,30,30,30 的节奏最多约 9~10 行,现状(每「1 秒 + 启动耗时」一行)会远超 12 行。
// 下限 5 行用来保证脚本在窗口内确实一直在重试(没有放弃、没有退出)。
import test from 'node:test';
import assert from 'node:assert/strict';
import { withWorld, occupy, sleep } from './helpers.mjs';

test('行为2:端口持续被占 130 秒,提示行 5~12 行且守护脚本仍在运行', { timeout: 200_000 }, async () => {
  await withWorld('t02', async (w) => {
    w.occupier = await occupy(w.port);
    w.start();
    await sleep(130_000);
    const n = w.looseCount();
    assert.ok(w.guard.exited === null, `守护脚本不应自行退出,实际已退出 ${JSON.stringify(w.guard.exited)}`);
    assert.ok(n <= 12, `130 秒内提示行应不超过 12 行(按 10 分钟不超过 25 行折算),实际 ${n} 行`);
    assert.ok(n >= 5, `130 秒内提示行应至少 5 行(脚本应持续重试),实际 ${n} 行`);
  });
});
