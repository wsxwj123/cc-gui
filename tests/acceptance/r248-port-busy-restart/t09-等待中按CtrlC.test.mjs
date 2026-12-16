// 行为 9:macOS 上在 D 为 30 的等待期间按一次 Ctrl-C → 脚本立即结束,不再出现新的提示行,P 上无监听进程。
// 终端的 Ctrl-C 是给前台进程组发 SIGINT;这里守护脚本是独立进程组组长,对整个进程组发 SIGINT 来模拟。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { withWorld, runOccupied, listenerPids, sleep } from './helpers.mjs';

test('行为9:30 秒等待期间 Ctrl-C,3 秒内脚本结束、无新提示行、端口无监听者', { timeout: 250_000 }, async () => {
  await withWorld('t09', async (w) => {
    const prompts = await runOccupied(w, 6, 200_000);
    assert.ok(prompts.length >= 6 && prompts[5].d === 30, `应先走到 D=30 的等待,实际 D 序列 ${prompts.map((p) => p.d).join(',') || '(无新格式提示行)'}`);
    await w.occupier.close(); // 占用者放掉,这样「P 上无监听进程」只可能是脚本/后端留下的
    w.occupier = null;
    const before = w.looseCount();
    process.kill(-w.guard.pgid, 'SIGINT');
    for (let i = 0; i < 30 && !w.guard.exited; i += 1) await sleep(100);
    assert.ok(w.guard.exited, 'Ctrl-C 后 3 秒内守护脚本应结束,实际仍在运行');
    await sleep(4_000);
    assert.equal(w.looseCount(), before, `Ctrl-C 之后不应再出现提示行,实际多了 ${w.looseCount() - before} 行`);
    const lsof = spawnSync('lsof', ['-nP', `-iTCP:${w.port}`, '-sTCP:LISTEN'], { encoding: 'utf8' });
    assert.equal(String(lsof.stdout).trim(), '', `P 上不应有监听进程,实际:\n${lsof.stdout}`);
    assert.deepEqual(listenerPids(w.port), []);
  });
});
