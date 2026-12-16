// 行为 1:占用 P 运行 gui.command,提示行的 D 依次为 1、2、4、8、16、30、30、30,
// 且相邻两次后端启动的实际间隔与 D 相差不超过「1 秒 + 一次后端启动耗时」。
import test from 'node:test';
import assert from 'node:assert/strict';
import { withWorld, runOccupied, DELAY_SEQ_8 } from './helpers.mjs';

test('行为1:端口被占时重试等待依次为 1,2,4,8,16,30,30,30 秒,实际间隔与之相符', { timeout: 280_000 }, async () => {
  await withWorld('t01', async (w) => {
    const prompts = await runOccupied(w, 8, 240_000);
    assert.ok(prompts.length >= 8, `应至少出现 8 条新格式提示行,实际 ${prompts.length} 条`);
    const first8 = prompts.slice(0, 8);
    assert.deepEqual(first8.map((p) => p.d), DELAY_SEQ_8, `前 8 条提示行的等待秒数,实际 ${first8.map((p) => p.d).join(',')}`);
    assert.deepEqual(first8.map((p) => p.code), Array(8).fill(1), '端口被占时后端退出码均应为 1');
    for (let i = 0; i < 7; i += 1) {
      const gap = (first8[i + 1].t - first8[i].t) / 1000;
      const startupBound = (first8[i + 1].n ?? 0) + 1; // 下一次后端从启动到退出的耗时上界(整秒数 + 1)
      assert.ok(Math.abs(gap - first8[i].d) <= 1 + startupBound,
        `第 ${i + 1}→${i + 2} 条提示行实际间隔 ${gap.toFixed(1)}s 应与 D=${first8[i].d}s 相差不超过 ${1 + startupBound}s`);
      assert.ok(gap >= first8[i].d - 0.5, `第 ${i + 1}→${i + 2} 条提示行间隔 ${gap.toFixed(1)}s 不应短于 D=${first8[i].d}s`);
    }
  });
});
