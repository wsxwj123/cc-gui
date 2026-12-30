// r361a-rollback-queue-steer-think 纯黑盒 API 验收（一）：T01–T04, T05a, T13–T15
// 覆盖 B01–B04（打断丢弃记录回退）、B05/B06 API（SESSION_MESSAGE_STARTED_UNPERSISTED 拆码与 SESSION_CHANGED 冲突）、
// B13–B15（紧邻钩子附着/连续并入/未回答工具链的已并入消息回退）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, before, test } from 'node:test';
import {
  isoAt,
  newUuid,
  sleep,
  startIsolatedServer,
  waitFor,
  WIN_SDK_FAKE_CLI_SKIP,
} from './helpers/r361a-harness.mjs';

let srv;

before(async () => {
  srv = await startIsolatedServer({ tag: 'api-rollback', enableFakeCloudflared: false });
});

after(async () => {
  if (srv) await srv.stop();
});

const NUMBERED = new Set(['user', 'assistant', 'system', 'attachment', 'progress']);
const isNumbered = (r) => r && typeof r.uuid === 'string' && r.uuid && NUMBERED.has(r.type);

test('T01 [B01] 末尾打断丢弃消息回退成功：越过前置附着行落第1轮末尾、probe校验通过、不改写原文件、后续续接正常且无单独文件检查点', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const ws = srv.createWorkspace('b01');
  const droppedUuid = newUuid();
  const sess = srv.writeSession(ws, {
    buildLines: ({ mk, u0, a0 }) => {
      const h1 = newUuid();
      const s1 = newUuid();
      const intr = newUuid();
      return {
        h1, s1, intr,
        recs: [
          mk.user(u0, null, 'B01 第一轮问题', isoAt(1, 0)),
          mk.asst(a0, u0, 'B01 第一轮回答', isoAt(1, 5)),
          mk.hookSuccess(h1, a0, isoAt(2, 0), 'UserPromptSubmit'),
          mk.skillListing(s1, h1, isoAt(2, 1)),
          mk.droppedInterrupt(intr, s1, [droppedUuid], isoAt(2, 2)),
        ],
      };
    },
  });

  const beforeRaw = srv.readRaw(sess);
  const numberedBefore = srv.readRecords(sess).filter(isNumbered);

  const { pv, sub } = await srv.previewAndCommit(sess, { uuid: droppedUuid }, { probe: true });
  assert.equal(pv.status, 200, `预览须返回 200，实际 ${pv.status}: ${pv.text}`);
  assert.equal(pv.json?.ok, true);
  assert.equal(pv.json?.requiresNewSession, false);
  assert.equal(pv.json?.report?.target, 'dropped', `report.target 须为 dropped，实际 ${JSON.stringify(pv.json?.report)}`);
  assert.equal(pv.json?.report?.forkAtUuid, sess.a0, `forkAtUuid 须越过前置附着记录落在第 1 轮末尾 ${sess.a0}`);
  assert.equal(pv.json?.report?.dropsTurnUuid ?? null, null, 'dropped 回退不得触发单轮 --resume-drops-turn 严格断言');
  assert.equal(pv.json?.report?.probed, true, 'probe:true 时须经命令行校验通过');

  const probeLaunch = srv.launchLog(ws.name).at(-1);
  assert.ok(probeLaunch, 'probe:true 须启动命令行校验进程');
  assert.equal(srv.argValue(probeLaunch.argv, '--resume-session-at'), sess.a0);
  assert.equal(srv.argValue(probeLaunch.argv, '--resume-drops-turn'), undefined, '校验进程不得带 --resume-drops-turn');

  assert.equal(sub.status, 200, `提交须返回 200（不再误报 409 SESSION_CHANGED），实际 ${sub.status}: ${sub.text}`);
  assert.equal(sub.json?.ok, true);
  assert.equal(sub.json?.report?.target, 'dropped');
  assert.equal(sub.json?.report?.forkAtUuid, sess.a0);
  assert.equal(srv.readRaw(sess).startsWith(beforeRaw), true, '提交不得改写原会话记录既有字节');
  assert.deepEqual(srv.readRecords(sess).filter(isNumbered), numberedBefore, '原有带编号记录须完全保持不变');
  assert.equal(srv.readRewindPoint(sess.sid)?.forkAtUuid, sess.a0, '须写入指向第 1 轮末尾的待生效回退点');

  // 工作区文件回退边界：被打断丢弃的消息无独立文件检查点 -> 404 MESSAGE_NOT_FOUND
  const rf = await srv.api('POST', `/api/sessions/${sess.sid}/rewind-files`, {
    projectHash: sess.hash,
    messageUuid: droppedUuid,
    dryRun: true,
  });
  assert.equal(rf.status, 404, `被打断丢弃消息调 rewind-files 须返回 404，实际 ${rf.status}: ${rf.text}`);
  assert.equal(rf.json?.code, 'MESSAGE_NOT_FOUND');

  // 后续发送从第 1 轮末尾续接
  srv.setScenario(ws.name, { mode: 'fast', chunkCount: 2, chunkIntervalMs: 30 });
  const nextUuid = newUuid();
  const nextRes = await srv.chat(sess, 'B01 重发续接提问', { messageUuid: nextUuid });
  assert.equal(nextRes.status, 200, `续接发送须返回 200: ${nextRes.text}`);
  const persisted = await waitFor(() => srv.readRecords(sess).find((r) => r.type === 'user' && r.uuid === nextUuid), 15_000);
  assert.ok(persisted, '续接新提问行须落盘');
  assert.equal(persisted.parentUuid, sess.a0, '新提问行 parentUuid 须接在第 1 轮末尾');
});

test('T02 [B02] 中间打断丢弃消息回退：其后已有第3轮问答时预览与提交均200、隐去第2轮打断与第3轮并从第1轮末尾续接', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const ws = srv.createWorkspace('b02');
  const droppedUuid = newUuid();
  const sess = srv.writeSession(ws, {
    buildLines: ({ mk, u0, a0 }) => {
      const h1 = newUuid();
      const intr = newUuid();
      const u3 = newUuid();
      const a3 = newUuid();
      return {
        intr, u3, a3,
        recs: [
          mk.user(u0, null, 'B02 第1轮问', isoAt(1, 0)),
          mk.asst(a0, u0, 'B02 第1轮答', isoAt(1, 5)),
          mk.hookSuccess(h1, a0, isoAt(2, 0), 'UserPromptSubmit'),
          mk.droppedInterrupt(intr, h1, [droppedUuid], isoAt(2, 2)),
          mk.user(u3, intr, 'B02 第3轮问', isoAt(3, 0)),
          mk.asst(a3, u3, 'B02 第3轮答', isoAt(3, 5)),
        ],
      };
    },
  });

  const { pv, sub } = await srv.previewAndCommit(sess, { uuid: droppedUuid }, { probe: true });
  assert.equal(pv.status, 200, `中间打断丢弃预览须 200: ${pv.text}`);
  assert.equal(pv.json?.report?.target, 'dropped');
  assert.equal(pv.json?.report?.forkAtUuid, sess.a0);
  assert.equal(sub.status, 200, `中间打断丢弃提交须 200: ${sub.text}`);

  // 当前分支视图须隐去第 2 轮打断记录及第 3 轮问答
  const msgs = await srv.messages(sess);
  assert.equal(msgs.status, 200);
  assert.ok(msgs.text.includes('B02 第1轮问') && msgs.text.includes('B02 第1轮答'), '第 1 轮问答须保留');
  assert.equal(msgs.text.includes('B02 第3轮问'), false, '第 3 轮提问须从当前分支隐去');
  assert.equal(msgs.text.includes('B02 第3轮答'), false, '第 3 轮回答须从当前分支隐去');

  srv.setScenario(ws.name, { mode: 'fast', chunkCount: 2, chunkIntervalMs: 30 });
  const retryUuid = newUuid();
  const r = await srv.chat(sess, 'B02 重发第2轮', { messageUuid: retryUuid });
  assert.equal(r.status, 200, `重发须 200: ${r.text}`);
  const row = await waitFor(() => srv.readRecords(sess).find((x) => x.type === 'user' && x.uuid === retryUuid), 15_000);
  assert.ok(row, '重发提问行须落盘');
  assert.equal(row.parentUuid, sess.a0, '重发提问须接在第 1 轮末尾');
});

test('T03 [B03] 首条提问被打断转新建草稿（first）+ 压缩后首条提问被打断精确落压缩摘要/边界（dropped 不误报压缩前）', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const ws = srv.createWorkspace('b03');

  // ① 首条提问被打断：仅含前置附着记录 + 打断丢弃记录
  const droppedFirst = newUuid();
  const sessFirst = srv.writeSession(ws, {
    buildLines: ({ mk }) => {
      const s0 = newUuid();
      const intr0 = newUuid();
      return {
        recs: [
          mk.skillListing(s0, null, isoAt(1, 0)),
          mk.droppedInterrupt(intr0, s0, [droppedFirst], isoAt(1, 2)),
        ],
      };
    },
  });
  const beforeFirst = srv.readRaw(sessFirst);
  const { pv: pv1, sub: sub1 } = await srv.previewAndCommit(sessFirst, { uuid: droppedFirst }, { probe: true });
  assert.equal(pv1.status, 200, `首条被打断预览须 200: ${pv1.text}`);
  assert.equal(pv1.json?.report?.target, 'first');
  assert.equal(pv1.json?.report?.forkAtUuid, null);
  assert.equal(pv1.json?.requiresNewSession, true);
  assert.equal(sub1.status, 200, `首条被打断提交须 200: ${sub1.text}`);
  assert.equal(sub1.json?.resultSessionId, null, '首条被打断提交须返回 resultSessionId: null 转新建草稿');
  assert.equal(srv.readRaw(sessFirst), beforeFirst, '原会话记录须保持原样保留');

  // ② 压缩之后的首条提问被打断（紧邻 compact_boundary -> compact summary -> 前置 hook -> 打断记录）
  const droppedAfterCompact = newUuid();
  const sessCompact = srv.writeSession(ws, {
    buildLines: ({ mk, u0, a0 }) => {
      const bd = newUuid();
      const sm = newUuid();
      const hk = newUuid();
      const intr = newUuid();
      return {
        bd, sm, hk, intr,
        recs: [
          mk.user(u0, null, 'B03 压缩前问', isoAt(1, 0)),
          mk.asst(a0, u0, 'B03 压缩前答', isoAt(1, 5)),
          mk.boundary(bd, isoAt(2, 0), a0),
          mk.summary(sm, bd, isoAt(2, 1)),
          mk.hookSuccess(hk, sm, isoAt(2, 2), 'UserPromptSubmit'),
          mk.droppedInterrupt(intr, hk, [droppedAfterCompact], isoAt(2, 3)),
        ],
      };
    },
  });

  const { pv: pv2, sub: sub2 } = await srv.previewAndCommit(sessCompact, { uuid: droppedAfterCompact }, { probe: true });
  assert.equal(pv2.status, 200, `压缩后首条被打断预览须 200（不得误报 BEFORE_COMPACT），实际 ${pv2.status}: ${pv2.text}`);
  assert.equal(pv2.json?.report?.target, 'dropped');
  assert.ok(
    [sessCompact.sm, sessCompact.bd].includes(pv2.json?.report?.forkAtUuid),
    `forkAtUuid 须落在压缩摘要 ${sessCompact.sm} 或压缩边界 ${sessCompact.bd}，实际 ${pv2.json?.report?.forkAtUuid}`,
  );
  assert.equal(sub2.status, 200, `压缩后首条被打断提交须 200: ${sub2.text}`);
  assert.equal(sub2.json?.report?.target, 'dropped');
});

test('T04 [B04] 打断丢弃记录边界矩阵：压缩前409、跨记录重复歧义409、废弃分支404、多编号宿主大小写无关、连续两次打断回滚第2次', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const ws = srv.createWorkspace('b04');

  // ① 压缩边界之前的非首条打断丢弃记录 -> 409 SESSION_REWIND_BEFORE_COMPACT
  const droppedPreCompact = newUuid();
  const sPre = srv.writeSession(ws, {
    buildLines: ({ mk, u0, a0 }) => {
      const intrPre = newUuid();
      const bd = newUuid();
      const sm = newUuid();
      const u2 = newUuid();
      const a2 = newUuid();
      return {
        recs: [
          mk.user(u0, null, 'B04 压缩前第1问', isoAt(1, 0)),
          mk.asst(a0, u0, 'B04 压缩前第1答', isoAt(1, 5)),
          mk.droppedInterrupt(intrPre, a0, [droppedPreCompact], isoAt(2, 0)),
          mk.boundary(bd, isoAt(3, 0), intrPre),
          mk.summary(sm, bd, isoAt(3, 1)),
          mk.user(u2, sm, 'B04 压缩后问', isoAt(4, 0)),
          mk.asst(a2, u2, 'B04 压缩后答', isoAt(4, 5)),
        ],
      };
    },
  });
  const rPre = await srv.trim(sPre, { uuid: droppedPreCompact, dryRun: true });
  assert.equal(rPre.status, 409, `压缩前打断记录须返 409，实际 ${rPre.status}: ${rPre.text}`);
  assert.equal(rPre.json?.code, 'SESSION_REWIND_BEFORE_COMPACT');

  // ② 两条不同打断记录重复标记同一被丢弃编号（跨全文件）-> 409 SESSION_ANCHOR_AMBIGUOUS
  const dupUuid = newUuid();
  const sDup = srv.writeSession(ws, {
    buildLines: ({ mk, u0, a0 }) => {
      const i1 = newUuid();
      const i2 = newUuid();
      return {
        recs: [
          mk.user(u0, null, 'B04 歧义第1问', isoAt(1, 0)),
          mk.asst(a0, u0, 'B04 歧义第1答', isoAt(1, 5)),
          mk.droppedInterrupt(i1, a0, [dupUuid], isoAt(2, 0)),
          mk.droppedInterrupt(i2, i1, [dupUuid], isoAt(2, 5)),
        ],
      };
    },
  });
  const rDup = await srv.trim(sDup, { uuid: dupUuid, dryRun: true });
  assert.equal(rDup.status, 409, `重复标记同一被丢弃编号须返 409，实际 ${rDup.status}: ${rDup.text}`);
  assert.equal(rDup.json?.code, 'SESSION_ANCHOR_AMBIGUOUS');

  // ③ 废弃分支上的打断丢弃记录 -> 404 SESSION_NOT_FOUND
  const deadDrop = newUuid();
  const sDead = srv.writeSession(ws, {
    buildLines: ({ mk, u0, a0 }) => {
      const deadIntr = newUuid();
      const liveU = newUuid();
      const liveA = newUuid();
      return {
        recs: [
          mk.user(u0, null, 'B04 分叉前问', isoAt(1, 0)),
          mk.asst(a0, u0, 'B04 分叉前答', isoAt(1, 5)),
          mk.droppedInterrupt(deadIntr, a0, [deadDrop], isoAt(2, 0)),
          mk.user(liveU, a0, 'B04 当前主枝问', isoAt(3, 0)),
          mk.asst(liveA, liveU, 'B04 当前主枝答', isoAt(3, 5)),
        ],
      };
    },
  });
  const rDead = await srv.trim(sDead, { uuid: deadDrop, dryRun: true });
  assert.equal(rDead.status, 404, `废弃分支上的打断记录须返 404，实际 ${rDead.status}: ${rDead.text}`);
  assert.equal(rDead.json?.code, 'SESSION_NOT_FOUND');

  // ④ 单条打断记录含多个被丢弃编号：以其中任一编号（含大写变体）发起回退均唯一命中成功
  const multiA = newUuid();
  const multiB = newUuid();
  const sMulti = srv.writeSession(ws, {
    buildLines: ({ mk, u0, a0 }) => {
      const intr = newUuid();
      return {
        intr,
        recs: [
          mk.user(u0, null, 'B04 多编号第1问', isoAt(1, 0)),
          mk.asst(a0, u0, 'B04 多编号第1答', isoAt(1, 5)),
          mk.droppedInterrupt(intr, a0, [multiA, multiB], isoAt(2, 0)),
        ],
      };
    },
  });
  const rMultiA = await srv.trim(sMulti, { uuid: multiA.toUpperCase(), dryRun: true, probe: true });
  assert.equal(rMultiA.status, 200, `多编号宿主大写匹配 A 须 200: ${rMultiA.text}`);
  assert.equal(rMultiA.json?.report?.target, 'dropped');
  assert.equal(rMultiA.json?.report?.forkAtUuid, sMulti.a0);
  const { pv: pvB, sub: subB } = await srv.previewAndCommit(sMulti, { uuid: multiB.toUpperCase() }, { probe: true });
  assert.equal(pvB.status, 200, `多编号宿主大写匹配 B 预览须 200: ${pvB.text}`);
  assert.equal(subB.status, 200, `多编号宿主大写匹配 B 提交须 200: ${subB.text}`);

  // ⑤ 连续两次被打断后回滚第 2 次：停在第 1 次打断记录处，保留前序且 probe:true 通过
  const drop1 = newUuid();
  const drop2 = newUuid();
  const sSeq = srv.writeSession(ws, {
    buildLines: ({ mk, u0, a0 }) => {
      const i1 = newUuid();
      const h2 = newUuid();
      const i2 = newUuid();
      return {
        i1, i2,
        recs: [
          mk.user(u0, null, 'B04 连续打断第1问', isoAt(1, 0)),
          mk.asst(a0, u0, 'B04 连续打断第1答', isoAt(1, 5)),
          mk.droppedInterrupt(i1, a0, [drop1], isoAt(2, 0)),
          mk.hookSuccess(h2, i1, isoAt(2, 1), 'UserPromptSubmit'),
          mk.droppedInterrupt(i2, h2, [drop2], isoAt(2, 2)),
        ],
      };
    },
  });
  const { pv: pvSeq, sub: subSeq } = await srv.previewAndCommit(sSeq, { uuid: drop2 }, { probe: true });
  assert.equal(pvSeq.status, 200, `连续两次打断回滚第2次预览须 200: ${pvSeq.text}`);
  assert.equal(pvSeq.json?.report?.target, 'dropped');
  assert.equal(pvSeq.json?.report?.forkAtUuid, sSeq.i1, `须精准停在第1次打断记录 ${sSeq.i1} 处`);
  assert.equal(subSeq.status, 200, `连续两次打断回滚第2次提交须 200: ${subSeq.text}`);
});

test('T05a [B05/B06-API] 命令行已开始处理但未落盘精确返回 409 SESSION_MESSAGE_STARTED_UNPERSISTED；真正并发新写入仍返 409 SESSION_CHANGED', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  // ① 真未落盘且已开始处理 -> 409 SESSION_MESSAGE_STARTED_UNPERSISTED（不再复用 SESSION_CHANGED）且不误撤后方排队
  const ws1 = srv.createWorkspace('b05a');
  const sess1 = srv.writeSession(ws1);
  srv.setScenario(ws1.name, { mode: 'fast', rowDelayMs: 6_000, chunkCount: 2, chunkIntervalMs: 50 });

  const msgStarted = newUuid();
  const qAfter = newUuid();
  const rChat = await srv.chat(sess1, 'B05 已开始处理但延迟写盘', { messageUuid: msgStarted });
  assert.equal(rChat.status, 200, `首发须 200: ${rChat.text}`);
  await waitFor(() => srv.stdinLog(ws1.name).some((e) => e.uuid === msgStarted), 15_000);
  await sleep(450);

  // 在后方排入一条正常排队消息
  const rQ = await srv.api('POST', '/api/chat/queue', {
    sessionId: sess1.sid,
    uuid: qAfter,
    content: 'B05 后方正常排队消息',
  });
  assert.equal(rQ.status, 200, `后方排队须 200: ${rQ.text}`);

  try {
    const pv = await srv.trim(sess1, { uuid: msgStarted, dryRun: true });
    assert.equal(pv.status, 200, `未落盘预览须返回 absent 200: ${pv.text}`);
    assert.equal(pv.json?.report?.target, 'absent');

    const sub = await srv.trim(sess1, {
      uuid: msgStarted,
      dryRun: false,
      baseVersion: pv.json.baseVersion,
      previewToken: pv.json.previewToken,
    });
    assert.equal(sub.status, 409, `已开始未落盘提交须返回 409，实际 ${sub.status}: ${sub.text}`);
    assert.deepEqual(sub.json, {
      ok: false,
      code: 'SESSION_MESSAGE_STARTED_UNPERSISTED',
      error: '这条消息命令行已经开始处理，但尚未写入会话记录，请稍候重试',
    });
    assert.equal(srv.readRewindPoint(sess1.sid), null, '409 拒绝后不得写回退点');
    // 后方正常排队消息未被误撤
    const qSt = await srv.api('POST', '/api/chat/queue/status', {
      sessionId: sess1.sid,
      cwd: sess1.cwd,
      since: 0,
      uuids: [qAfter],
    });
    assert.equal(qSt.status, 200);
    assert.equal(qSt.json?.items?.[0]?.verdict, 'queued', '后方排队消息不得被误撤');
  } finally {
    srv.abortWs(ws1.name);
    await srv.stopAllChats();
  }

  // ② B06 真正并发写入冲突：预览后、提交前向 JSONL 追加带编号记录 -> 仍返回 409 SESSION_CHANGED
  const ws2 = srv.createWorkspace('b06a');
  const sess2 = srv.writeSession(ws2, {
    buildLines: ({ mk, u0, a0 }) => {
      const u2 = newUuid();
      const a2 = newUuid();
      return {
        u2, a2,
        recs: [
          mk.user(u0, null, 'B06 第1问', isoAt(1, 0)),
          mk.asst(a0, u0, 'B06 第1答', isoAt(1, 5)),
          mk.user(u2, a0, 'B06 第2问', isoAt(2, 0)),
          mk.asst(a2, u2, 'B06 第2答', isoAt(2, 5)),
        ],
      };
    },
  });
  const pv2 = await srv.trim(sess2, { uuid: sess2.u2, dryRun: true });
  assert.equal(pv2.status, 200, `B06 预览须 200: ${pv2.text}`);
  const u3 = newUuid();
  const a3 = newUuid();
  srv.appendRecords(sess2, [
    sess2.mk.user(u3, sess2.a2, 'B06 并发新写入提问', isoAt(3, 0)),
    sess2.mk.asst(a3, u3, 'B06 并发新写入回答', isoAt(3, 5)),
  ]);
  const sub2 = await srv.trim(sess2, {
    uuid: sess2.u2,
    dryRun: false,
    baseVersion: pv2.json.baseVersion,
    previewToken: pv2.json.previewToken,
  });
  assert.equal(sub2.status, 409, `真实并发写入须返 409: ${sub2.text}`);
  assert.equal(sub2.json?.code, 'SESSION_CHANGED');
});

test('T13 [B13] 紧邻钩子附着记录的已并入消息回滚成功（大小写无关）+ 上溯链顶转 first + 压缩前 409 + 孤立断链 404', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const ws = srv.createWorkspace('b13');

  // ① tool_result -> hook_success + stop_hook_summary -> queued_command -> assistant，分别用原样与大写气泡编号 / source_uuid 回退
  const steerSource = newUuid();
  const sess = srv.writeSession(ws, {
    buildLines: ({ mk, u0 }) => {
      const tu = newUuid();
      const tr = newUuid();
      const hk1 = newUuid();
      const hk2 = newUuid();
      const att = newUuid();
      const a2 = newUuid();
      return {
        tu, tr, hk1, hk2, att, a2,
        recs: [
          mk.user(u0, null, 'B13 主提问', isoAt(1, 0)),
          mk.toolUse(tu, u0, 'toolu_b13_1', isoAt(1, 2)),
          mk.toolResult(tr, tu, 'toolu_b13_1', isoAt(1, 4)),
          mk.hookSuccess(hk1, tr, isoAt(1, 5), 'PostToolUse'),
          mk.stopHookSummary(hk2, hk1, isoAt(1, 6)),
          mk.queued(att, hk2, steerSource, 'B13 并入补充指令', isoAt(1, 7)),
          mk.asst(a2, att, 'B13 并入后的回复', isoAt(1, 9)),
        ],
      };
    },
  });

  // 大写气泡编号与大写 source_uuid 预览 + probe:true 均越过钩子附着行落到 tool_result
  for (const anchor of [sess.att.toUpperCase(), steerSource.toUpperCase()]) {
    const pv = await srv.trim(sess, { uuid: anchor, dryRun: true, probe: true });
    assert.equal(pv.status, 200, `锚点 ${anchor} 预览须 200（不得报 SESSION_REWIND_MISMATCH），实际 ${pv.status}: ${pv.text}`);
    assert.equal(pv.json?.report?.target, 'fold');
    assert.equal(pv.json?.report?.forkAtUuid, sess.tr, `forkAtUuid 须越过钩子附着行落在 tool_result ${sess.tr}`);
    assert.equal(pv.json?.report?.probed, true);
  }
  const { pv, sub } = await srv.previewAndCommit(sess, { uuid: steerSource }, { probe: true });
  assert.equal(pv.status, 200);
  assert.equal(sub.status, 200, `提交须 200: ${sub.text}`);
  assert.equal(sub.json?.report?.target, 'fold');
  assert.equal(sub.json?.report?.forkAtUuid, sess.tr);

  // ② 压缩边界之前的已并入消息 -> 409 SESSION_REWIND_BEFORE_COMPACT
  const preSteer = newUuid();
  const sPre = srv.writeSession(ws, {
    buildLines: ({ mk, u0 }) => {
      const tu = newUuid();
      const tr = newUuid();
      const att = newUuid();
      const a2 = newUuid();
      const bd = newUuid();
      const sm = newUuid();
      const u2 = newUuid();
      const a3 = newUuid();
      return {
        recs: [
          mk.user(u0, null, 'B13 压缩前主问', isoAt(1, 0)),
          mk.toolUse(tu, u0, 'toolu_b13_pre', isoAt(1, 2)),
          mk.toolResult(tr, tu, 'toolu_b13_pre', isoAt(1, 4)),
          mk.queued(att, tr, preSteer, 'B13 压缩前并入', isoAt(1, 5)),
          mk.asst(a2, att, 'B13 压缩前答', isoAt(1, 6)),
          mk.boundary(bd, isoAt(2, 0), a2),
          mk.summary(sm, bd, isoAt(2, 1)),
          mk.user(u2, sm, 'B13 压缩后问', isoAt(3, 0)),
          mk.asst(a3, u2, 'B13 压缩后答', isoAt(3, 5)),
        ],
      };
    },
  });
  const rPre = await srv.trim(sPre, { uuid: preSteer, dryRun: true });
  assert.equal(rPre.status, 409, `压缩前已并入消息须返 409: ${rPre.text}`);
  assert.equal(rPre.json?.code, 'SESSION_REWIND_BEFORE_COMPACT');

  // ③ 上溯非对话附着行到链顶无有效前序节点 -> 转 first / resultSessionId: null
  const topSteer = newUuid();
  const sTop = srv.writeSession(ws, {
    buildLines: ({ mk }) => {
      const sk = newUuid();
      const att = newUuid();
      const a1 = newUuid();
      return {
        recs: [
          mk.skillListing(sk, null, isoAt(1, 0)),
          mk.queued(att, sk, topSteer, 'B13 链顶并入消息', isoAt(1, 1)),
          mk.asst(a1, att, 'B13 链顶回复', isoAt(1, 2)),
        ],
      };
    },
  });
  const { pv: pvTop, sub: subTop } = await srv.previewAndCommit(sTop, { uuid: topSteer });
  assert.equal(pvTop.status, 200, `上溯链顶无有效对话节点预览须 200: ${pvTop.text}`);
  assert.equal(pvTop.json?.report?.target, 'first');
  assert.equal(pvTop.json?.requiresNewSession, true);
  assert.equal(subTop.status, 200);
  assert.equal(subTop.json?.resultSessionId, null);

  // ④ 直接断链的孤立异常并入记录 -> 404 SESSION_NOT_FOUND
  const orphanSteer = newUuid();
  const sOrph = srv.writeSession(ws, {
    buildLines: ({ mk, u0, a0 }) => {
      const att = newUuid();
      return {
        recs: [
          mk.user(u0, null, 'B13 正常主问', isoAt(1, 0)),
          mk.asst(a0, u0, 'B13 正常主答', isoAt(1, 5)),
          mk.queued(att, newUuid(), orphanSteer, 'B13 断链孤立并入', isoAt(2, 0)),
        ],
      };
    },
  });
  const rOrph = await srv.trim(sOrph, { uuid: orphanSteer, dryRun: true });
  assert.equal(rOrph.status, 404, `孤立断链并入记录须返 404，实际 ${rOrph.status}: ${rOrph.text}`);
  assert.equal(rOrph.json?.code, 'SESSION_NOT_FOUND');
});

test('T14 [B14] 连续多条并入消息精确回滚第2条（含前序未回答工具调用）：精准停在 S1，S1 保留、仅 S2 及后续被裁且可续接', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const ws = srv.createWorkspace('b14');
  const s1Src = newUuid();
  const s2Src = newUuid();
  const sess = srv.writeSession(ws, {
    buildLines: ({ mk, u0 }) => {
      const tuUnanswered = newUuid();
      const att1 = newUuid();
      const hk = newUuid();
      const att2 = newUuid();
      const aAfter = newUuid();
      return {
        tuUnanswered, att1, att2, aAfter,
        recs: [
          mk.user(u0, null, 'B14 主提问', isoAt(1, 0)),
          // S1 之前故意存在一条未完成 tool_use（无对应 tool_result）
          mk.toolUse(tuUnanswered, u0, 'toolu_b14_unanswered', isoAt(1, 2)),
          mk.queued(att1, tuUnanswered, s1Src, 'B14 连续并入 S1', isoAt(1, 4)),
          mk.hookSuccess(hk, att1, isoAt(1, 5), 'PostToolUse'),
          mk.queued(att2, hk, s2Src, 'B14 连续并入 S2', isoAt(1, 6)),
          mk.asst(aAfter, att2, 'B14 S2 之后的回复', isoAt(1, 8)),
        ],
      };
    },
  });

  const { pv, sub } = await srv.previewAndCommit(sess, { uuid: s2Src }, { probe: true });
  assert.equal(pv.status, 200, `连续并入回滚 S2 预览须 200: ${pv.text}`);
  assert.equal(pv.json?.report?.target, 'fold');
  assert.equal(pv.json?.report?.forkAtUuid, sess.att1, `须精准停在前一条已并入消息 S1 (${sess.att1}) 处`);
  assert.equal(sub.status, 200, `连续并入回滚 S2 提交须 200: ${sub.text}`);

  const msgs = await srv.messages(sess);
  assert.equal(msgs.status, 200);
  assert.ok(msgs.text.includes('B14 连续并入 S1'), 'S1 须完整保留');
  assert.equal(msgs.text.includes('B14 连续并入 S2'), false, 'S2 须被移除');
  assert.equal(msgs.text.includes('B14 S2 之后的回复'), false, 'S2 之后回复须被移除');

  srv.setScenario(ws.name, { mode: 'fast', chunkCount: 2, chunkIntervalMs: 30 });
  const contUuid = newUuid();
  const rCont = await srv.chat(sess, 'B14 续接新对话', { messageUuid: contUuid });
  assert.equal(rCont.status, 200, `回滚 S2 后应能正常继续对话: ${rCont.text}`);
  const row = await waitFor(() => srv.readRecords(sess).find((r) => r.type === 'user' && r.uuid === contUuid), 15_000);
  assert.ok(row);
  assert.equal(row.parentUuid, sess.att1, '新提问须接在 S1 节点之后');
});

test('T15 [B15] 并入消息前存在连续多条未回答工具调用回复时的安全上溯回退：不报 MISMATCH、probe通过且读回视图零残留', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const ws = srv.createWorkspace('b15');
  const steerSrc = newUuid();
  const sess = srv.writeSession(ws, {
    buildLines: ({ mk, u0 }) => {
      const tu1 = newUuid();
      const tr1 = newUuid();
      const un1 = newUuid();
      const un2 = newUuid();
      const un3 = newUuid();
      const att = newUuid();
      const aFinal = newUuid();
      return {
        tu1, tr1, un1, un2, un3, att, aFinal,
        recs: [
          mk.user(u0, null, 'B15 主提问', isoAt(1, 0)),
          mk.toolUse(tu1, u0, 'toolu_b15_done', isoAt(1, 1)),
          mk.toolResult(tr1, tu1, 'toolu_b15_done', isoAt(1, 2)),
          // 连续 3 条未回答的 tool_use assistant 行，均无 tool_result
          mk.toolUse(un1, tr1, 'toolu_b15_un_1', isoAt(1, 3), { input: { command: 'echo un1' } }),
          mk.toolUse(un2, un1, 'toolu_b15_un_2', isoAt(1, 4), { input: { command: 'echo un2' } }),
          mk.toolUse(un3, un2, 'toolu_b15_un_3', isoAt(1, 5), { input: { command: 'echo un3' } }),
          mk.queued(att, un3, steerSrc, 'B15 未完成工具后的并入消息', isoAt(1, 6)),
          mk.asst(aFinal, att, 'B15 并入后的最终回复', isoAt(1, 8)),
        ],
      };
    },
  });

  const { pv, sub } = await srv.previewAndCommit(sess, { uuid: steerSrc }, { probe: true });
  assert.equal(pv.status, 200, `连续未回答工具调用前并入回退预览须 200（不得报 SESSION_REWIND_MISMATCH），实际 ${pv.status}: ${pv.text}`);
  assert.equal(pv.json?.report?.target, 'fold');
  assert.equal(pv.json?.report?.forkAtUuid, sess.tr1, `forkAtUuid 须向上越过全部 3 条未回答工具调用落回 ${sess.tr1}`);
  assert.equal(pv.json?.report?.probed, true);
  assert.equal(sub.status, 200, `提交须 200: ${sub.text}`);

  const msgs = await srv.messages(sess);
  assert.equal(msgs.status, 200);
  for (const droppedId of ['toolu_b15_un_1', 'toolu_b15_un_2', 'toolu_b15_un_3', 'B15 未完成工具后的并入消息', 'B15 并入后的最终回复']) {
    assert.equal(msgs.text.includes(droppedId), false, `回退后历史视图不得残留 ${droppedId}`);
  }
  assert.ok(msgs.text.includes('toolu_b15_done'), '之前已完成的工具调用须完整保留');
});
