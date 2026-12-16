// 行为 7:后端入口文件无法加载(启动即崩溃、退出码非 0)→ 提示行的 D 序列与行为 1 相同。
// 在临时拷贝里造(server/index.js 一加载就抛错);为控制耗时,只核对前 6 条(1,2,4,8,16,30)。
import test from 'node:test';
import assert from 'node:assert/strict';
import { withWorld, makeBrokenEntryCopy } from './helpers.mjs';

test('行为7:后端入口无法加载时,重试等待同样按 1,2,4,8,16,30 递增且退出码非 0', { timeout: 200_000 }, async () => {
  await withWorld('t07', async (w) => {
    const copy = makeBrokenEntryCopy(w);
    w.start(copy);
    const prompts = await w.waitPrompts(6, 150_000);
    assert.ok(prompts.length >= 6, `应至少出现 6 条新格式提示行,实际 ${prompts.length} 条`);
    assert.deepEqual(prompts.slice(0, 6).map((p) => p.d), [1, 2, 4, 8, 16, 30], `D 序列,实际 ${prompts.map((p) => p.d).join(',')}`);
    assert.ok(prompts.slice(0, 6).every((p) => p.code !== 0), `后端启动即崩溃,退出码应均非 0,实际 ${prompts.map((p) => p.code).join(',')}`);
    assert.equal(w.guard.exited, null, '守护脚本不应自行退出');
  });
});
