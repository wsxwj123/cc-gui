// r363-sdk-thin-shell-sandbox-import 后端 API / WS 契约黑盒测试（一）：T01–T04
// 覆盖：§1.2、§2 及行为清单 B05 / B06 / B07 / B08
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import {
  WIN_SDK_FAKE_CLI_SKIP,
  httpRaw,
  newUuid,
  sleep,
  startIsolatedServer,
  waitFor,
} from './helpers/harness.mjs';

test('T01 [B05] POST /api/sessions/batch-archive 跨工作区批量归档与取消归档、缓存即时刷新与单次 sessions-batch-changed 聚合广播', async () => {
  const srv = await startIsolatedServer({ tag: 'api-t01-batch-archive' });
  let ws = null;
  try {
    const wsA = srv.createWorkspace('r363-t01-alpha');
    const wsB = srv.createWorkspace('r363-t01-beta');
    const s1 = srv.seedSession(wsA, { title: 'T01工作区A会话1', ageMs: 120_000 });
    const s2 = srv.seedSession(wsA, { title: 'T01工作区A会话2', ageMs: 90_000 });
    const s3 = srv.seedSession(wsB, { title: 'T01工作区B会话3', ageMs: 60_000 });
    const sKeep = srv.seedSession(wsB, { title: 'T01工作区B保留活跃会话', ageMs: 30_000 });

    ws = await srv.connectWs();
    await sleep(120);
    ws.clear();

    // 1) 跨 2 工作区批量归档 3 条活跃会话
    const archRes = await srv.api('POST', '/api/sessions/batch-archive', {
      items: [
        { projectHash: wsA.hash, sessionId: s1.sid },
        { projectHash: wsA.hash, sessionId: s2.sid },
        { projectHash: wsB.hash, sessionId: s3.sid },
      ],
      archived: true,
    });
    assert.equal(archRes.status, 200, `批量归档须返 200，实际 ${archRes.status}: ${archRes.text}`);
    assert.equal(archRes.json?.ok, true, 'ok 须为 true');
    assert.equal(archRes.json?.archived, true, 'archived 须回显 true');
    assert.equal(archRes.json?.total, 3, 'total 须为 3');
    assert.equal(archRes.json?.deduped, 0, '无重复项时 deduped 须为 0');
    assert.equal(archRes.json?.succeeded?.length, 3, 'succeeded 须包含全部 3 条');
    assert.deepEqual(archRes.json?.failed, [], 'failed 须为空数组');
    assert.equal(
      archRes.json.total,
      archRes.json.succeeded.length + archRes.json.failed.length,
      '恒满足 total === succeeded.length + failed.length',
    );

    // 磁盘归档标记与未勾选会话完整性核验
    assert.equal(fs.existsSync(s1.archivedFile), true, 's1 须落盘 .archived 标记');
    assert.equal(fs.existsSync(s2.archivedFile), true, 's2 须落盘 .archived 标记');
    assert.equal(fs.existsSync(s3.archivedFile), true, 's3 须落盘 .archived 标记');
    assert.equal(fs.existsSync(sKeep.archivedFile), false, '未选中的 sKeep 不得被归档');

    // /api/sessions/archived 缓存须即时刷新包含 3 条新归档会话
    const list1 = await srv.api('GET', '/api/sessions/archived');
    assert.equal(list1.status, 200, `GET /api/sessions/archived 须返 200: ${list1.text}`);
    const archIds1 = new Set((list1.json?.items || []).map((x) => x.sessionId));
    assert.equal(archIds1.has(s1.sid) && archIds1.has(s2.sid) && archIds1.has(s3.sid), true, '归档列表缓存须即时包含全部 3 条');
    assert.equal(archIds1.has(sKeep.sid), false, '活跃会话不得出现在归档列表中');

    // 校验 WS 仅广播单次聚合 sessions-batch-changed(archive)
    const evArch = await ws.waitForMessage((m) => m?.type === 'sessions-batch-changed' && m?.action === 'archive', 5_000);
    await sleep(300);
    const archBroadcasts = ws.messages.filter((m) => m?.type === 'sessions-batch-changed' && m?.action === 'archive');
    assert.equal(archBroadcasts.length, 1, `批量归档 3 条须仅发送 1 次聚合广播，实际 ${archBroadcasts.length}`);
    assert.deepEqual(new Set(evArch.projectHashes || []), new Set([wsA.hash, wsB.hash]), '广播 projectHashes 须涵盖受影响的 2 个工作区');
    assert.deepEqual(new Set(evArch.sessionIds || []), new Set([s1.sid, s2.sid, s3.sid]), '广播 sessionIds 须涵盖全部 3 条成功项');

    // 2) 跨工作区批量取消归档 2 条
    ws.clear();
    const unarchRes = await srv.api('POST', '/api/sessions/batch-archive', {
      items: [
        { projectHash: wsA.hash, sessionId: s1.sid },
        { projectHash: wsB.hash, sessionId: s3.sid },
      ],
      archived: false,
    });
    assert.equal(unarchRes.status, 200, `批量取消归档须返 200，实际 ${unarchRes.status}: ${unarchRes.text}`);
    assert.equal(unarchRes.json?.ok, true);
    assert.equal(unarchRes.json?.archived, false, 'archived 须回显 false');
    assert.equal(unarchRes.json?.total, 2);
    assert.equal(unarchRes.json?.deduped, 0);
    assert.equal(unarchRes.json?.succeeded?.length, 2);
    assert.deepEqual(unarchRes.json?.failed, []);

    assert.equal(fs.existsSync(s1.archivedFile), false, 's1 取消归档后须移除 .archived 标记');
    assert.equal(fs.existsSync(s3.archivedFile), false, 's3 取消归档后须移除 .archived 标记');
    assert.equal(fs.existsSync(s2.archivedFile), true, '未取消的 s2 须继续保持已归档');

    const list2 = await srv.api('GET', '/api/sessions/archived');
    assert.equal(list2.status, 200);
    const archIds2 = new Set((list2.json?.items || []).map((x) => x.sessionId));
    assert.equal(archIds2.has(s1.sid), false, '取消归档后 s1 须从归档缓存移除');
    assert.equal(archIds2.has(s3.sid), false, '取消归档后 s3 须从归档缓存移除');
    assert.equal(archIds2.has(s2.sid), true, 's2 仍须保留在归档列表中');

    const evUnarch = await ws.waitForMessage((m) => m?.type === 'sessions-batch-changed' && m?.action === 'unarchive', 5_000);
    await sleep(300);
    const unarchBroadcasts = ws.messages.filter((m) => m?.type === 'sessions-batch-changed' && m?.action === 'unarchive');
    assert.equal(unarchBroadcasts.length, 1, `批量取消归档须仅发送 1 次聚合广播，实际 ${unarchBroadcasts.length}`);
    assert.deepEqual(new Set(evUnarch.sessionIds || []), new Set([s1.sid, s3.sid]), '取消归档广播 sessionIds 须匹配');
  } finally {
    ws?.terminate();
    await srv.stop();
  }
});

test('T02 [B07] 批量归档与删除混入非法元素（空标识 INVALID_SESSION_ITEM 不 500）、大小写去重与 total === succeeded + failed', async () => {
  const srv = await startIsolatedServer({ tag: 'api-t02-invalid-and-dedupe' });
  try {
    const ws = srv.createWorkspace('r363-t02-mix');
    const sArch1 = srv.seedSession(ws, { title: 'T02归档真实1' });
    const sArch2 = srv.seedSession(ws, { title: 'T02归档真实2' });
    const sDel1 = srv.seedSession(ws, { title: 'T02删除真实1' });
    const sDel2 = srv.seedSession(ws, { title: 'T02删除真实2' });
    const missingSid = newUuid();

    // 1) batch-archive 混合批次：2 真实 + 1 重复（sessionId 大小写差异）+ 1 不存在 + 3 非法元素（null / 数字 / 字段非字符串）
    const rArch = await srv.api('POST', '/api/sessions/batch-archive', {
      items: [
        { projectHash: ws.hash, sessionId: sArch1.sid },
        { projectHash: ws.hash, sessionId: sArch1.sid.toUpperCase() }, // 全平台 sessionId 小写去重
        { projectHash: ws.hash, sessionId: sArch2.sid },
        { projectHash: ws.hash, sessionId: missingSid },
        null,
        42,
        { projectHash: 123, sessionId: 'bad-type' },
      ],
      archived: true,
    });
    assert.equal(rArch.status, 200, `混入非法元素绝不可 500，须返 200: ${rArch.status} ${rArch.text}`);
    assert.equal(rArch.json?.ok, true);
    assert.equal(rArch.json?.deduped, 1, 'sessionId 大小写重复项须计入 deduped === 1');
    assert.equal(rArch.json?.succeeded?.length, 2, '2 条真实会话须成功归档');
    assert.equal(rArch.json?.failed?.length, 4, '1 条不存在 + 3 条非法元素须全部归入 failed');
    assert.equal(
      rArch.json.total,
      rArch.json.succeeded.length + rArch.json.failed.length,
      'batch-archive 恒满足 total === succeeded.length + failed.length',
    );
    assert.equal(rArch.json.total, 6, '去重后有效处理总数应为 6');

    const archInvalid = rArch.json.failed.filter((x) => x.code === 'INVALID_SESSION_ITEM');
    assert.equal(archInvalid.length, 3, '3 条非法元素均须标注 INVALID_SESSION_ITEM');
    for (const item of archInvalid) {
      assert.equal(item.projectHash, '', '非法元素 projectHash 须为空字符串');
      assert.equal(item.sessionId, '', '非法元素 sessionId 须为空字符串');
      assert.equal(typeof item.error, 'string');
      assert.ok(item.error.length > 0, '非法元素 error 须为非空说明');
    }
    const archMissing = rArch.json.failed.find((x) => x.sessionId === missingSid);
    assert.equal(archMissing?.code, 'SESSION_NOT_FOUND', '不存在会话须标注 SESSION_NOT_FOUND');

    // 2) batch-delete 同款混合批次
    const rDel = await srv.api('POST', '/api/sessions/batch-delete', {
      items: [
        { projectHash: ws.hash, sessionId: sDel1.sid },
        { projectHash: ws.hash, sessionId: sDel1.sid.toUpperCase() },
        { projectHash: ws.hash, sessionId: sDel2.sid },
        { projectHash: ws.hash, sessionId: missingSid },
        'not-an-object',
        { projectHash: ws.hash, sessionId: null },
      ],
    });
    assert.equal(rDel.status, 200, `batch-delete 混入非法元素绝不可 500，须返 200: ${rDel.status} ${rDel.text}`);
    assert.equal(rDel.json?.ok, true);
    assert.equal(rDel.json?.deduped, 1, 'batch-delete 去重计数须为 1');
    assert.equal(rDel.json?.succeeded?.length, 2, '2 条真实会话须成功删除');
    assert.equal(rDel.json?.failed?.length, 3, '1 条不存在 + 2 条非法元素须归入 failed');
    assert.equal(
      rDel.json.total,
      rDel.json.succeeded.length + rDel.json.failed.length,
      'batch-delete 恒满足 total === succeeded.length + failed.length',
    );
    const delInvalid = rDel.json.failed.filter((x) => x.code === 'INVALID_SESSION_ITEM');
    assert.equal(delInvalid.length, 2, '2 条非法元素须标注 INVALID_SESSION_ITEM');
    for (const item of delInvalid) {
      assert.equal(item.projectHash, '', 'batch-delete 非法元素 projectHash 须为空字符串');
      assert.equal(item.sessionId, '', 'batch-delete 非法元素 sessionId 须为空字符串');
    }
    assert.equal(fs.existsSync(sDel1.file), false, 'sDel1 磁盘文件须已删除');
    assert.equal(fs.existsSync(sDel2.file), false, 'sDel2 磁盘文件须已删除');
  } finally {
    await srv.stop();
  }
});

test('T03 [B08] 归档 >100 / 删除 >50 / 非法参数返 400 INVALID_BATCH_INPUT，静态与动态公网受限双档统一返 403 LOCAL_ONLY', async () => {
  const srv = await startIsolatedServer({ tag: 'api-t03-limits-and-remote', enableFakeCloudflared: true });
  try {
    const ws = srv.createWorkspace('r363-t03-sec');
    const s1 = srv.seedSession(ws, { title: 'T03安全守卫样本会话' });

    // 1) 参数超限与非法入参 -> 400 INVALID_BATCH_INPUT，磁盘零改动
    const makeItems = (n) => Array.from({ length: n }, () => ({ projectHash: ws.hash, sessionId: s1.sid }));
    const badInputs = [
      ['归档 101 条超限', '/api/sessions/batch-archive', { items: makeItems(101), archived: true }],
      ['归档空数组', '/api/sessions/batch-archive', { items: [], archived: true }],
      ['归档 items 非数组', '/api/sessions/batch-archive', { items: 'bad', archived: true }],
      ['归档 archived 非布尔字符串', '/api/sessions/batch-archive', { items: [{ projectHash: ws.hash, sessionId: s1.sid }], archived: 'true' }],
      ['归档缺少 archived 字段', '/api/sessions/batch-archive', { items: [{ projectHash: ws.hash, sessionId: s1.sid }] }],
      ['删除 51 条超限', '/api/sessions/batch-delete', { items: makeItems(51) }],
      ['删除空数组', '/api/sessions/batch-delete', { items: [] }],
      ['删除 items 非数组', '/api/sessions/batch-delete', { items: null }],
    ];
    for (const [label, ep, body] of badInputs) {
      const r = await srv.api('POST', ep, body);
      assert.equal(r.status, 400, `${label}: 须返 400，实际 ${r.status}: ${r.text}`);
      assert.equal(r.json?.code, 'INVALID_BATCH_INPUT', `${label}: code 须为 INVALID_BATCH_INPUT，实际 ${r.text}`);
    }
    assert.equal(fs.existsSync(s1.file), true, '400 拒绝后磁盘会话文件必须完好无损');
    assert.equal(fs.existsSync(s1.archivedFile), false, '400 拒绝后不得产生归档标记');

    // 2) 动态托管隧道受限档（accessProfile: standard）-> 403 LOCAL_ONLY
    const dyn = await srv.startTunnelAndLogin('standard', 'r363-dyn-gate', 'R363!DynGate#2026', '203.0.113.63');
    const dynAuth = await httpRaw(srv.port, {
      method: 'GET',
      path: '/api/auth-status',
      headers: dyn.headers(),
    });
    assert.equal(dynAuth.status, 200, `/api/auth-status 须返 200: ${dynAuth.text}`);
    assert.equal(dynAuth.json?.isLocal, false, '动态受限隧道 /api/auth-status 须标识非本机');

    for (const [ep, body] of [
      ['/api/sessions/batch-archive', { items: [{ projectHash: ws.hash, sessionId: s1.sid }], archived: true }],
      ['/api/sessions/batch-delete', { items: [{ projectHash: ws.hash, sessionId: s1.sid }] }],
    ]) {
      const r = await httpRaw(srv.port, { method: 'POST', path: ep, headers: dyn.headers(), body });
      assert.equal(r.status, 403, `动态受限隧道请求 ${ep} 须返 403，实际 ${r.status}: ${r.text}`);
      assert.equal(r.json?.code, 'LOCAL_ONLY', `动态受限隧道请求 ${ep} code 须为 LOCAL_ONLY，实际 ${r.text}`);
    }
    await srv.api('POST', '/api/tunnel/emergency-stop');

    // 3) 静态外置隧道受限模式（network.json tunnelHostname）-> 403 LOCAL_ONLY
    const stat = await srv.setupStaticTunnelAndLogin('static.r363.local', 'R363!StaticGate#2026', '203.0.113.64');
    const statAuth = await httpRaw(srv.port, {
      method: 'GET',
      path: '/api/auth-status',
      headers: stat.headers(),
    });
    assert.equal(statAuth.status, 200, `静态隧道 /api/auth-status 须返 200: ${statAuth.text}`);
    assert.equal(statAuth.json?.isLocal, false, '静态隧道 /api/auth-status 须标识非本机');

    for (const [ep, body] of [
      ['/api/sessions/batch-archive', { items: [{ projectHash: ws.hash, sessionId: s1.sid }], archived: true }],
      ['/api/sessions/batch-delete', { items: [{ projectHash: ws.hash, sessionId: s1.sid }] }],
    ]) {
      const r = await httpRaw(srv.port, { method: 'POST', path: ep, headers: stat.headers(), body });
      assert.equal(r.status, 403, `静态外置隧道请求 ${ep} 须返 403，实际 ${r.status}: ${r.text}`);
      assert.equal(r.json?.code, 'LOCAL_ONLY', `静态外置隧道请求 ${ep} code 须为 LOCAL_ONLY，实际 ${r.text}`);
    }
    assert.equal(fs.existsSync(s1.file), true, '双档 403 拦截后磁盘会话文件必须保持零改动');
    assert.equal(fs.existsSync(s1.archivedFile), false, '双档 403 拦截后不得写入归档标记');
  } finally {
    await srv.stop();
  }
});

test('T04 [B06] batch-delete 归属预检防误杀活进程、正常停进程删盘、停进程超时 SESSION_BUSY 与共享软预算 BATCH_TIMEOUT', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  // ── 阶段 A：归属预检防误杀 + 正常停进程删盘与单次聚合广播 ──
  const srvA = await startIsolatedServer({ tag: 'api-t04a-ownership' });
  let wsA = null;
  let chatA = null;
  try {
    const p1 = srvA.createWorkspace('r363-t04-proj1');
    const p2 = srvA.createWorkspace('r363-t04-proj2');
    const sLive = srvA.seedSession(p1, { title: 'T04活进程会话' });
    const sStatic = srvA.seedSession(p2, { title: 'T04静态会话' });

    srvA.writeScript('t04-live-normal', {
      autoSessionState: true,
      steps: [
        { touchFile: 't04-live-started.flag' },
        { waitFile: 't04-live-release.flag', timeoutMs: 30_000 },
        { say: 'T04_LIVE_DONE' },
      ],
    });

    chatA = await srvA.startChat({ sessionId: sLive.sid, cwd: p1.cwd, prompt: '启动 R363_SCRIPT:t04-live-normal' });
    assert.ok(await waitFor(() => srvA.hasCtl('t04-live-started.flag'), 15_000), '假 CLI 须进入运行态');

    // ① 传入错误 projectHash (p2.hash) 配真实在跑 sessionId (sLive.sid) -> 标 SESSION_NOT_FOUND 且绝不误杀真进程
    const wrongOwner = await srvA.api('POST', '/api/sessions/batch-delete', {
      items: [{ projectHash: p2.hash, sessionId: sLive.sid }],
    });
    assert.equal(wrongOwner.status, 200, `错归属请求须返 200 部分失败: ${wrongOwner.text}`);
    assert.equal(wrongOwner.json?.succeeded?.length, 0);
    assert.equal(wrongOwner.json?.failed?.[0]?.code, 'SESSION_NOT_FOUND', '错归属须标 SESSION_NOT_FOUND');
    assert.equal(fs.existsSync(sLive.file), true, '错归属绝不可删除原会话文件');

    const activeAfterWrong = await srvA.api('GET', '/api/agents/active');
    const stillAlive = (activeAfterWrong.json?.agents || []).some((a) => a.sessionId === sLive.sid);
    assert.equal(stillAlive, true, '错 projectHash 归属预检失败后绝不可误杀同名会话活进程');

    // ② 正确归属批量删除：活进程 + 静态会话 -> 并行停进程、删盘并仅发 1 次 sessions-batch-changed(delete)
    wsA = await srvA.connectWs();
    await sleep(100);
    wsA.clear();

    const okDel = await srvA.api('POST', '/api/sessions/batch-delete', {
      items: [
        { projectHash: p1.hash, sessionId: sLive.sid },
        { projectHash: p2.hash, sessionId: sStatic.sid },
      ],
    });
    assert.equal(okDel.status, 200, `批量删除须返 200: ${okDel.text}`);
    assert.equal(okDel.json?.succeeded?.length, 2, `2 条会话须全部成功删除: ${okDel.text}`);
    assert.deepEqual(okDel.json?.failed, []);
    assert.equal(fs.existsSync(sLive.file), false, '活进程停止后其磁盘文件须删除');
    assert.equal(fs.existsSync(sStatic.file), false, '静态会话磁盘文件须删除');

    const delEv = await wsA.waitForMessage((m) => m?.type === 'sessions-batch-changed' && m?.action === 'delete', 5_000);
    await sleep(300);
    const delCount = wsA.messages.filter((m) => m?.type === 'sessions-batch-changed' && m?.action === 'delete').length;
    assert.equal(delCount, 1, `批量删除须仅发 1 次聚合广播，实际 ${delCount}`);
    assert.deepEqual(new Set(delEv.sessionIds || []), new Set([sLive.sid, sStatic.sid]));
  } finally {
    chatA?.sse.close();
    wsA?.terminate();
    await srvA.stop();
  }

  // ── 阶段 B：停进程超时 SESSION_BUSY（公开环境变量 CGUI_BATCH_DELETE_STOP_TIMEOUT_MS=600） ──
  const srvB = await startIsolatedServer({
    tag: 'api-t04b-busy',
    extraEnv: {
      CGUI_BATCH_DELETE_STOP_TIMEOUT_MS: '600',
      CGUI_BATCH_DELETE_BUDGET_MS: '10000',
    },
  });
  let chatB = null;
  try {
    const p = srvB.createWorkspace('r363-t04-busy');
    const sStubborn = srvB.seedSession(p, { title: 'T04拒退进程会话' });
    const sNormal = srvB.seedSession(p, { title: 'T04同批可删会话' });

    srvB.writeScript('t04-stubborn', {
      steps: [
        { ignoreTerm: true },
        { touchFile: 't04-stubborn-ready.flag' },
        { waitFile: 't04-stubborn-never.flag', timeoutMs: 25_000 },
      ],
    });
    chatB = await srvB.startChat({ sessionId: sStubborn.sid, cwd: p.cwd, prompt: '启动 R363_SCRIPT:t04-stubborn' });
    assert.ok(await waitFor(() => srvB.hasCtl('t04-stubborn-ready.flag'), 15_000), '拒退假 CLI 须进入运行态');

    const rBusy = await srvB.api('POST', '/api/sessions/batch-delete', {
      items: [
        { projectHash: p.hash, sessionId: sStubborn.sid },
        { projectHash: p.hash, sessionId: sNormal.sid },
      ],
    });
    assert.equal(rBusy.status, 200, `存在超时拒退进程须返 200 部分失败: ${rBusy.text}`);
    assert.equal(rBusy.json?.total, 2);
    assert.equal(rBusy.json?.succeeded?.length, 1, `同批普通会话须照常成功删除: ${rBusy.text}`);
    assert.equal(rBusy.json?.succeeded?.[0]?.sessionId, sNormal.sid);
    const busyFail = (rBusy.json?.failed || []).find((x) => x.sessionId === sStubborn.sid);
    assert.equal(busyFail?.code, 'SESSION_BUSY', `停进程超时项须标注 SESSION_BUSY，实际 ${rBusy.text}`);
    assert.equal(fs.existsSync(sStubborn.file), true, 'SESSION_BUSY 项必须跳过删盘，保留原 .jsonl');
    assert.equal(fs.existsSync(sNormal.file), false, '同批普通会话须已删盘');
  } finally {
    chatB?.sse.close();
    await srvB.stop();
  }

  // ── 阶段 C：全流程共享软预算超时 BATCH_TIMEOUT（CGUI_BATCH_DELETE_BUDGET_MS=400 + STOP_TIMEOUT=700） ──
  const srvC = await startIsolatedServer({
    tag: 'api-t04c-timeout',
    extraEnv: {
      CGUI_BATCH_DELETE_BUDGET_MS: '400',
      CGUI_BATCH_DELETE_STOP_TIMEOUT_MS: '700',
    },
  });
  let chatC = null;
  try {
    const p = srvC.createWorkspace('r363-t04-timeout');
    const sSlow = srvC.seedSession(p, { title: 'T04慢退耗尽预算会话' });
    const sRest1 = srvC.seedSession(p, { title: 'T04待中止剩余会话1' });
    const sRest2 = srvC.seedSession(p, { title: 'T04待中止剩余会话2' });

    srvC.writeScript('t04-slow-drain', {
      steps: [
        { ignoreTerm: true },
        { touchFile: 't04-slow-ready.flag' },
        { waitFile: 't04-slow-never.flag', timeoutMs: 25_000 },
      ],
    });
    chatC = await srvC.startChat({ sessionId: sSlow.sid, cwd: p.cwd, prompt: '启动 R363_SCRIPT:t04-slow-drain' });
    assert.ok(await waitFor(() => srvC.hasCtl('t04-slow-ready.flag'), 15_000), '耗预算假 CLI 须进入运行态');

    const rTimeout = await srvC.api('POST', '/api/sessions/batch-delete', {
      items: [
        { projectHash: p.hash, sessionId: sSlow.sid },
        { projectHash: p.hash, sessionId: sRest1.sid },
        { projectHash: p.hash, sessionId: sRest2.sid },
      ],
    });
    assert.equal(rTimeout.status, 200, `触及共享软预算须返 200 部分失败: ${rTimeout.text}`);
    assert.equal(rTimeout.json?.total, 3);
    assert.equal(
      rTimeout.json.total,
      (rTimeout.json.succeeded?.length || 0) + (rTimeout.json.failed?.length || 0),
      '超时后仍须满足 total === succeeded.length + failed.length',
    );
    const timeoutItems = (rTimeout.json?.failed || []).filter((x) => x.code === 'BATCH_TIMEOUT');
    assert.ok(timeoutItems.length >= 2, `耗尽共享软预算后剩余未删项须标注 BATCH_TIMEOUT，实际: ${rTimeout.text}`);
    for (const item of timeoutItems) {
      const targetFile = item.sessionId === sRest1.sid ? sRest1.file : (item.sessionId === sRest2.sid ? sRest2.file : null);
      if (targetFile) {
        assert.equal(fs.existsSync(targetFile), true, `BATCH_TIMEOUT 中止项 (${item.sessionId}) 不得被删盘`);
      }
    }
  } finally {
    chatC?.sse.close();
    await srvC.stop();
  }
});
