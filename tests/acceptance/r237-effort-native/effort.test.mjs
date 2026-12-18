// r237-effort-native 验收(真实命令行 + 本机假上游,阶段一:命令行不加壳)。
// 每个场景在 before 里跑一遍,取得上游请求/进程号/文件字节等观测值;各用例只对观测值做一件事的断言。
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  PROJECTS, SETTINGS, upstream, startUpstream, newCtx, sendAndWait, chat, waitReply, pidOrFail, bgAlive, mk, sleep, envFail,
  firstReqWith, reqsFrom, readSettingsBytes, trust,
} from './helpers.mjs';

let up;
before(async () => { up = await startUpstream(); });
after(async () => { if (up) await up.stop(); });

const effortOf = (marker) => { const r = firstReqWith(marker); if (!r) throw envFail(`上游没有收到含 ${marker} 的主请求`); return r.effort; };

describe('行为1 保持开启 + 改强度:沿用同一进程、带新强度、不改 settings.json', () => {
  const r = {};
  before(async () => {
    const ctx = newCtx('s1'); const m1 = mk('1a'); const m2 = mk('1b');
    r.bytesBefore = readSettingsBytes();
    await sendAndWait(ctx, `${m1} 第一条`, m1, { effort: 'medium' });
    r.pid1 = pidOrFail(ctx);
    await sendAndWait(ctx, `${m2} 第二条`, m2, { effort: 'low' });
    r.pid2 = pidOrFail(ctx);
    r.e1 = effortOf(m1); r.e2 = effortOf(m2);
    r.bytesAfter = readSettingsBytes();
  });
  it('第二条上游请求的 effort 为 low(第一条为 medium)', () => { assert.deepEqual([r.e1, r.e2], ['medium', 'low']); });
  it('两条由同一个命令行进程处理(进程号相同)', () => { assert.equal(r.pid2, r.pid1); });
  it('隔离家目录的 settings.json 前后字节不变', () => { assert.ok(r.bytesAfter.equals(r.bytesBefore), 'settings.json 字节发生了变化'); });
});

describe('行为2 强度不变连发两条:同进程、同强度', () => {
  const r = {};
  before(async () => {
    const ctx = newCtx('s2'); const m1 = mk('2a'); const m2 = mk('2b');
    await sendAndWait(ctx, `${m1} 第一条`, m1, { effort: 'high' });
    r.pid1 = pidOrFail(ctx);
    await sendAndWait(ctx, `${m2} 第二条`, m2, { effort: 'high' });
    r.pid2 = pidOrFail(ctx);
    r.e1 = effortOf(m1); r.e2 = effortOf(m2);
  });
  it('进程号相同,两次上游请求 effort 都是 high', () => { assert.deepEqual({ pidSame: r.pid2 === r.pid1, e1: r.e1, e2: r.e2 }, { pidSame: true, e1: 'high', e2: 'high' }); });
});

describe('行为3 改回默认:有效强度取用户设置里的 effortLevel', () => {
  const r = {};
  before(async () => {
    const ctx = newCtx('s3'); const m1 = mk('3a'); const m2 = mk('3b');
    const orig = readSettingsBytes();
    try {
      const j = JSON.parse(orig.toString('utf8')); j.effortLevel = 'low';
      fs.writeFileSync(SETTINGS, JSON.stringify(j));
      await sendAndWait(ctx, `${m1} 第一条`, m1, { effort: 'medium' });
      await sendAndWait(ctx, `${m2} 第二条(默认)`, m2); // 不带 effort
      r.e1 = effortOf(m1); r.e2 = effortOf(m2);
    } finally { fs.writeFileSync(SETTINGS, orig); }
  });
  it('第一条 medium、第二条不带 effort 且设置里 effortLevel=low:第二条上游请求 effort 为 low', () => { assert.deepEqual([r.e1, r.e2], ['medium', 'low']); });
});

describe('行为4 回合进行中带新强度发消息(排队)', () => {
  const r = {};
  before(async () => {
    const ctx = newCtx('s4'); const m1 = mk('4a'); const m2 = mk('4b');
    r.m2 = m2;
    const a = await chat(ctx, `${m1} R237SLOW 慢回合`, { effort: 'medium' });
    r.status1 = a.status;
    const end = Date.now() + 60000;
    while (Date.now() < end && !firstReqWith(m1)) await sleep(100); // 等第一条的请求已发往上游(慢响应进行中)
    if (!firstReqWith(m1)) throw envFail('第一条的主请求没有到达假上游');
    const b = await chat(ctx, `${m2} 第二条(排队)`, { effort: 'high' });
    r.status2 = b.status; r.body2 = b.text.slice(0, 300);
    r.reply1 = await waitReply(ctx, m1); r.reply2 = await waitReply(ctx, m2);
    const dir = path.join(PROJECTS, ctx.hash);
    r.transcript = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n') : '';
    r.first = firstReqWith(m2); r.from = reqsFrom(m2);
  });
  it('当前回合正常结束:两次发送都 200、两条回复都出现、会话记录里没有被打断的标记', () => {
    assert.deepEqual({ s1: r.status1, s2: r.status2, reply1: r.reply1, reply2: r.reply2, interrupted: r.transcript.includes('[Request interrupted by user]') },
      { s1: 200, s2: 200, reply1: true, reply2: true, interrupted: false });
  });
  it('第一次出现第二条内容的上游请求及其之后的主请求,effort 全是 high', () => {
    assert.ok(r.first, '上游没有出现含第二条内容的主请求');
    assert.deepEqual(r.from.map((x) => x.effort), r.from.map(() => 'high'));
  });
});

describe('行为6 有后台命令在跑时改强度:进程保留、下一条就用新强度', () => {
  const r = {};
  before(async () => {
    const ctx = newCtx('s6'); const m1 = mk('6a'); const m2 = mk('6b');
    await sendAndWait(ctx, `${m1} R237BG 请在后台跑一个长命令`, m1, { effort: 'medium' });
    if (!bgAlive()) throw envFail('第一条之后后台 sleep 命令不在运行(夹具没造出「后台命令正在跑」)');
    r.pid1 = pidOrFail(ctx);
    await sendAndWait(ctx, `${m2} 第二条`, m2, { effort: 'low' });
    r.pid2 = pidOrFail(ctx);
    r.e2 = effortOf(m2);
  });
  it('第二条由同一个命令行进程处理(进程号相同)', () => { assert.equal(r.pid2, r.pid1); });
  it('第二条的上游请求 effort 为 low', () => { assert.equal(r.e2, 'low'); });
});

describe('行为7 两个保持开启的会话:A 改强度不影响 B', () => {
  const r = {};
  before(async () => {
    const A = newCtx('s7a'); const B = newCtx('s7b');
    const a1 = mk('7a'); const b1 = mk('7b'); const a2 = mk('7c'); const b2 = mk('7d');
    await sendAndWait(A, `${a1} A第一条`, a1, { effort: 'medium' });
    await sendAndWait(B, `${b1} B第一条`, b1, { effort: 'high' });
    await sendAndWait(A, `${a2} A第二条`, a2, { effort: 'low' });
    await sendAndWait(B, `${b2} B第二条`, b2, { effort: 'high' });
    r.ea2 = effortOf(a2); r.eb2 = effortOf(b2);
  });
  it('A 第二条为 low,B 第二条仍是 B 自己的 high', () => { assert.deepEqual({ A: r.ea2, B: r.eb2 }, { A: 'low', B: 'high' }); });
});

describe('行为8 强度变了且工作区也换了:换新进程、带新强度', () => {
  const r = {};
  before(async () => {
    const ctx = newCtx('s8'); const m1 = mk('8a'); const m2 = mk('8b');
    await sendAndWait(ctx, `${m1} 第一条`, m1, { effort: 'medium' });
    r.pid1 = pidOrFail(ctx);
    const ws2 = path.join(path.dirname(ctx.workspace), `${path.basename(ctx.workspace)}-moved`);
    fs.mkdirSync(ws2, { recursive: true });
    trust(ws2); // r249c:换到的工作区同样登记为已信任
    ctx.workspace = ws2; // 同一会话编号,换工作区
    await sendAndWait(ctx, `${m2} 第二条(换了工作区)`, m2, { effort: 'low' });
    r.pid2 = pidOrFail(ctx);
    r.e2 = effortOf(m2);
  });
  it('进程号不同,第二条上游请求 effort 为 low', () => { assert.deepEqual({ pidChanged: r.pid2 !== r.pid1, e2: r.e2 }, { pidChanged: true, e2: 'low' }); });
});
