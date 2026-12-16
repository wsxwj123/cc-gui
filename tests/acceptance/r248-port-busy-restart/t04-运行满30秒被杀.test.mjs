// 行为 4:后端已运行满 30 秒,用 kill -9 结束它 → 提示行 `code 137 after <≥30>s — relaunching in 1s…`,约 1 秒后后端重新监听 P。
import test from 'node:test';
import assert from 'node:assert/strict';
import { withWorld, sleep } from './helpers.mjs';

test('行为4:后端运行满 30 秒后被 kill -9,提示行 code 137 / N≥30 / 等 1 秒,随后重新监听', { timeout: 150_000 }, async () => {
  await withWorld('t04', async (w) => {
    w.start();
    assert.ok(await w.waitHttp200(60_000), '端口空闲时后端应在 60 秒内起来');
    const tHealthy = Date.now();
    const oldPid = await w.waitBackendPid(5_000);
    assert.ok(oldPid > 0, 'P 上应有后端监听进程');
    while (Date.now() - tHealthy < 32_000) await sleep(500); // 距启动完成已 ≥32 秒,即后端运行 ≥30 整秒
    const before = w.prompts().length;
    process.kill(oldPid, 'SIGKILL'); // kill -9:后端无法自行收尾,退出码为 137(用 SIGTERM 时后端会以 0 退出)
    const prompts = await w.waitPrompts(before + 1, 15_000, 15_000);
    assert.equal(prompts.length, before + 1, `kill 后应出现一条新提示行,实际总数 ${prompts.length}`);
    const p = prompts[before];
    assert.equal(p.code, 137, `退出码应为 137,实际原文 ${p.raw}`);
    assert.ok(p.n !== null && p.n >= 30, `运行秒数应 ≥30,实际原文 ${p.raw}`);
    assert.equal(p.d, 1, `运行满 30 秒后被结束,等待应为 1 秒(非 0 退出码但运行满 30 秒也复位),实际原文 ${p.raw}`);
    const newPid = await w.waitBackendPid(20_000, oldPid);
    assert.ok(newPid > 0 && newPid !== oldPid, `提示后后端应重新监听 P(新进程),实际监听者 ${newPid}`);
    assert.ok(await w.waitHttp200(20_000), '重新监听后页面应返回 200');
  });
});
