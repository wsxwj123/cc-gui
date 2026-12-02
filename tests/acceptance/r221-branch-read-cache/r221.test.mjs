// r221-branch-read-cache 验收:只通过后端 HTTP(读历史)与会话文件交互。
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  makeRoot, startBackend, dirNameOf, buildScenario, writeSession, getHistory, labelsOf,
  median, writeBigSession,
} from './helpers.mjs';

const B3_MB = Number(process.env.R221_B3_MB || 135);
const B1_EXPECTED = ['q1', 'a1', 'q2', 'a2', 'q3new', 'a3new'];
let ctx; let backend;

// 每个用例自建一个真实存在的工作目录 W 与 W/sub,返回 { W, hash }
function newWorkspace(name) {
  const W = path.join(ctx.root, 'ws', name);
  fs.mkdirSync(path.join(W, 'sub'), { recursive: true });
  const real = fs.realpathSync(W);
  return { W: real, hash: dirNameOf(real) };
}

describe('r221 分支读取:工作目录换过的会话', () => {
  before(async () => {
    ctx = makeRoot();
    backend = await startBackend(ctx.home, path.join(ctx.root, 'backend.log'));
  });
  after(async () => {
    if (backend) await backend.stop();
    if (ctx?.root && path.basename(ctx.root).startsWith('r221-')) fs.rmSync(ctx.root, { recursive: true, force: true });
  });

  it('B1 工作目录换过且有分叉副本:只显示当前分支 6 条,不含已回退的第三问/答', async () => {
    const { W, hash } = newWorkspace('b1');
    const sid = randomUUID();
    const s = buildScenario({ W });
    writeSession(ctx.home, hash, sid, s.main);
    writeSession(ctx.home, '-0dup', sid, s.dup);
    const { status, body } = await getHistory(sid, hash, 50);
    assert.equal(status, 200);
    assert.deepEqual(labelsOf(body.messages), B1_EXPECTED);
    assert.equal(body.hasMore, false);
  });

  it('B2 150 轮长会话 + 分叉副本:limit=120 一路翻页,合起来恰为当前分支全部、无重复、无已回退', async () => {
    const { W, hash } = newWorkspace('b2');
    const sid = randomUUID();
    const s = buildScenario({ W, prefixTurns: 150 });
    assert.equal(s.expected.length, 306);
    writeSession(ctx.home, hash, sid, s.main);
    writeSession(ctx.home, '-0dup', sid, s.dup);
    const pages = [];
    let before; let hasMore = true;
    for (let i = 0; i < 20 && hasMore; i++) {
      const { status, body } = await getHistory(sid, hash, 120, before);
      assert.equal(status, 200);
      pages.unshift(labelsOf(body.messages));
      hasMore = body.hasMore;
      before = body.beforeCursor;
      if (hasMore) assert.equal(Number.isInteger(before), true, 'hasMore=true 时 beforeCursor 应为整数');
    }
    assert.equal(hasMore, false, '20 页内应翻到头');
    const all = pages.flat();
    for (const [i, page] of pages.entries()) {
      assert.equal(page.includes('q3old') || page.includes('a3old'), false, `第 ${i} 页出现已回退的消息`);
    }
    assert.equal(new Set(all).size, all.length, '翻页结果有重复消息');
    assert.deepEqual(all, s.expected);
  });

  it('B3 大会话读第 2 次起的耗时:工作目录换过的 B 不超过没换过的 A 的 1.35 倍 + 100ms', async () => {
    const wa = newWorkspace('b3a'); const wb = newWorkspace('b3b');
    const sidA = randomUUID(); const sidB = randomUUID();
    const a = await writeBigSession({ home: ctx.home, dirName: wa.hash, sessionId: sidA, mb: B3_MB, cwdMain: wa.W, cwdSub: wa.W });
    const b = await writeBigSession({ home: ctx.home, dirName: wb.hash, sessionId: sidB, mb: B3_MB, cwdMain: wb.W, cwdSub: path.join(wb.W, 'sub') });
    assert.equal(a.total, b.total);
    const timed = async (sid, hash, last) => {
      const t0 = performance.now();
      const { status, body } = await getHistory(sid, hash, 120);
      const ms = performance.now() - t0;
      assert.equal(status, 200);
      assert.ok(body.messages.length > 0 && body.messages.length <= 120);
      assert.equal(labelsOf(body.messages).at(-1), last);
      return ms;
    };
    await timed(sidA, wa.hash, a.lastLabel); await timed(sidB, wb.hash, b.lastLabel); // 首次读不计时
    const ta = []; const tb = [];
    for (let i = 0; i < 3; i++) { ta.push(await timed(sidA, wa.hash, a.lastLabel)); tb.push(await timed(sidB, wb.hash, b.lastLabel)); }
    const ma = median(ta); const mb = median(tb);
    console.log(`B3 文件 A=${(a.bytes / 1e6).toFixed(1)}MB B=${(b.bytes / 1e6).toFixed(1)}MB; A=[${ta.map((x) => x.toFixed(0))}]ms 中位 ${ma.toFixed(0)}ms; B=[${tb.map((x) => x.toFixed(0))}]ms 中位 ${mb.toFixed(0)}ms; B/A=${(mb / ma).toFixed(2)}`);
    assert.ok(mb <= ma * 1.35 + 100, `B 中位 ${mb.toFixed(0)}ms 超过 A 中位 ${ma.toFixed(0)}ms × 1.35 + 100ms`);
  });

  it('B4 全程没换过工作目录且有分叉副本:仍恰好 6 条,与 B1 相同', async () => {
    const { W, hash } = newWorkspace('b4');
    const sid = randomUUID();
    const s = buildScenario({ W, mainCwdOnly: true });
    writeSession(ctx.home, hash, sid, s.main);
    writeSession(ctx.home, '-0dup', sid, s.dup);
    const { status, body } = await getHistory(sid, hash, 50);
    assert.equal(status, 200);
    assert.deepEqual(labelsOf(body.messages), B1_EXPECTED);
  });

  it('B5 会话放在换算不到的目录 -x-elsewhere 且全机仅此一份:恰好 6 条', async () => {
    const { W } = newWorkspace('b5');
    const sid = randomUUID();
    const s = buildScenario({ W });
    writeSession(ctx.home, '-x-elsewhere', sid, s.main);
    const { status, body } = await getHistory(sid, '-x-elsewhere', 50);
    assert.equal(status, 200);
    assert.deepEqual(labelsOf(body.messages), B1_EXPECTED);
  });

  it('B6 工作目录 W(含 W/sub)已被删除:读历史仍 200,恰好 6 条', async () => {
    const { W, hash } = newWorkspace('b6');
    const sid = randomUUID();
    const s = buildScenario({ W });
    writeSession(ctx.home, hash, sid, s.main);
    assert.ok(W.startsWith(ctx.root), '只删自己建的目录');
    fs.rmSync(W, { recursive: true, force: true });
    assert.equal(fs.existsSync(W), false);
    const { status, body } = await getHistory(sid, hash, 50);
    assert.equal(status, 200);
    assert.deepEqual(labelsOf(body.messages), B1_EXPECTED);
  });
});
