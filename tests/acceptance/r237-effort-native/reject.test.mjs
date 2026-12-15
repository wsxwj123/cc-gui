// r237-effort-native 验收(阶段二:真实命令行外套一层薄壳 claude-wrapper.mjs,把「思考强度热切」控制请求拒绝或吞掉)。
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, startUpstream, newCtx, sendAndWait, mk, envFail, firstReqWith } from './helpers.mjs';

let up;
before(async () => { up = await startUpstream(); });
after(async () => { if (up) await up.stop(); try { fs.writeFileSync(path.join(ROOT, 'wrapper-mode'), 'pass'); } catch { /* 忽略 */ } });

const LOG = path.join(ROOT, 'wrapper-intercepts.log');
const logLines = () => { try { return fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean).length; } catch { return 0; } };
const effortOf = (marker) => { const r = firstReqWith(marker); if (!r) throw envFail(`上游没有收到含 ${marker} 的主请求`); return r.effort; };
async function twoTurns(mode, tag) {
  fs.writeFileSync(path.join(ROOT, 'wrapper-mode'), mode);
  const ctx = newCtx(tag); const m1 = mk(`${tag}a`); const m2 = mk(`${tag}b`);
  const linesBefore = logLines();
  await sendAndWait(ctx, `${m1} 第一条`, m1, { effort: 'medium' });
  const t0 = Date.now();
  const second = await sendAndWait(ctx, `${m2} 第二条`, m2, { effort: 'low' });
  return { e1: effortOf(m1), e2: effortOf(m2), status2: second.status, bodyIsError: /"error"/.test(second.text), elapsedMs: Date.now() - t0, intercepted: logLines() - linesBefore };
}

describe('行为5 原生热切被拒:仍发送成功、回复、带新强度', () => {
  const r = {};
  before(async () => { Object.assign(r, await twoTurns('reject', 's5')); });
  it('第二条发送 200 且应答里没有错误、得到回复,上游请求 effort 为 low', () => {
    assert.deepEqual({ status: r.status2, err: r.bodyIsError, e1: r.e1, e2: r.e2 }, { status: 200, err: false, e1: 'medium', e2: 'low' });
  });
  it('前提:改强度时确实向命令行发出过强度相关的控制请求(并被壳拒绝)', () => { assert.ok(r.intercepted >= 1, `壳没有拦到任何强度控制请求(${r.intercepted})`); });
});

describe('错误契约 原生热切 5 秒内无响应:按改动前的做法处理、消息照常发送', () => {
  const r = {};
  before(async () => { Object.assign(r, await twoTurns('hang', 's5h')); });
  it('第二条发送 200、得到回复、effort 为 low,且 30 秒内完成(不被无响应的热切卡住)', () => {
    assert.deepEqual({ status: r.status2, err: r.bodyIsError, e2: r.e2, within30s: r.elapsedMs < 30000 }, { status: 200, err: false, e2: 'low', within30s: true });
  });
});
