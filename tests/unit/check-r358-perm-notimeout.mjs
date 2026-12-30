#!/usr/bin/env node
// r358 白盒单元测试：全类授权卡永不超时、独立三池配额、看门狗放行重置、下游 403 双检、断连清理与停服回收
// Run: node tests/unit/check-r358-perm-notimeout.mjs
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express from 'express';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
let passed = 0;
let failed = 0;

async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`  ✗ ${name}\n      ${String(e?.stack || e?.message || e).split('\n').slice(0, 6).join('\n      ')}`);
  }
}

console.log('r358 权限永不超时与三池配额白盒单元测试');

// ── 1. 虚拟时钟跨越 15m / 30m / 24h：permissions.js 零本地超时定时器，全类卡片永不超时 ──
await check('虚拟时钟跨越 15m/30m/24h：全类授权卡与 /permissions/request 永不超时', () => {
  const script = `
    import assert from 'node:assert/strict';
    import http from 'node:http';
    import express from 'express';

    // 拦截 setInterval，证实 permissions.js 不再安装本地 TTL 清理定时器
    const origSetInterval = globalThis.setInterval;
    const intervals = [];
    globalThis.setInterval = (fn, ms, ...args) => {
      intervals.push({ fn, ms });
      const t = origSetInterval(fn, ms, ...args);
      if (typeof t.unref === 'function') t.unref();
      return t;
    };

    let fakeNow = Date.now();
    const origDateNow = Date.now;
    Date.now = () => fakeNow;

    const permMod = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'server/routes/permissions.js')).href)});
    assert.equal(intervals.length, 0, 'permissions.js 不得再注册本地 TTL setInterval 定时器');

    const app = express();
    app.use(express.json());
    app.use('/api', permMod.default);
    const srv = http.createServer(app);
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;

    const getPending = async () => (await (await fetch('http://127.0.0.1:' + port + '/api/permissions/pending')).json()).items;

    try {
      const resolved = [];
      const pNormal = permMod.requestPermission({ toolName: 'Bash', toolInput: { command: 'ls' }, sessionId: 's-ttl' }).then((r) => { resolved.push('normal'); return r; });
      const pSub = permMod.requestPermission({ kind: 'subagent_spawn', toolName: 'Agent', toolInput: {}, sessionId: 's-ttl', requireUserConfirmed: true }).then((r) => { resolved.push('subagent'); return r; });
      const pAsk = permMod.requestPermission({ toolName: 'AskUserQuestion', toolInput: {}, sessionId: 's-ttl' }).then((r) => { resolved.push('ask'); return r; });
      const pPlan = permMod.requestPermission({ toolName: 'ExitPlanMode', toolInput: {}, sessionId: 's-ttl' }).then((r) => { resolved.push('plan'); return r; });
      const pElicit = permMod.requestElicitation({ serverName: 'demo', message: 'fill', requestedSchema: {}, sessionId: 's-ttl' }).then((r) => { resolved.push('elicit'); return r; });
      const pDialog = permMod.requestUserDialog({ dialogKind: 'refusal_fallback_prompt', payload: {}, sessionId: 's-ttl' }).then((r) => { resolved.push('dialog'); return r; });
      permMod.requestAutoDenialCard({ sessionId: 's-ttl', toolName: 'Bash', toolInput: { command: 'echo 1' } });
      const pHttp = fetch('http://127.0.0.1:' + port + '/api/permissions/request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toolName: 'Bash', toolInput: { command: 'pwd' }, sessionId: 's-ttl', hookEvent: 'PermissionRequest' }),
      }).then(async (r) => { resolved.push('http'); return r.json(); });

      // 等待 HTTP 挂起请求入表
      for (let i = 0; i < 50; i += 1) {
        if ((await getPending()).length === 8) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal((await getPending()).length, 8, '8 类卡片应全部挂起');

      // 推进时钟 15 分钟、30 分钟、24 小时
      for (const delta of [15 * 60_000, 30 * 60_000, 24 * 60 * 60_000]) {
        fakeNow += delta;
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(resolved.length, 0, '推进时钟后任何卡片均不得自动超时');
        assert.equal((await getPending()).length, 8, '推进时钟后 8 类卡片应全部保持待决');
      }

      // 24 小时后逐一应答均成功结算
      const items = await getPending();
      for (const card of items) {
        const resp = await fetch('http://127.0.0.1:' + port + '/api/permissions/respond/' + card.id, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-CGUI-Nonce': card.nonce },
          body: JSON.stringify({ decision: 'allow', userConfirmed: true }),
        });
        assert.equal(resp.status, 200);
      }
      await Promise.all([pNormal, pSub, pAsk, pPlan, pElicit, pDialog, pHttp]);
      assert.equal((await getPending()).length, 0);
    } finally {
      Date.now = origDateNow;
      srv.close();
    }
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], { stdio: 'pipe' });
});

// ── 2. 三池独立配额：外部 64 不饿死主会话阻塞卡 + auto_denial 单会话 16/全局 64 FIFO 跳过 resolving + 阻塞池 256 ──
await check('三池独立配额：外部 64 满返 429 不饿死主会话，auto_denial 按大小写归并单会话 16/空 sid 进全局 64 FIFO 跳过 resolving', async () => {
  const permMod = await import(pathToFileURL(path.join(ROOT, 'server/routes/permissions.js')).href);
  const { broadcast: origBroadcast, clients } = await import(pathToFileURL(path.join(ROOT, 'server/broadcast.js')).href);
  assert.equal(permMod.MAX_EXTERNAL_PERMISSION_REQUESTS, 64);
  assert.equal(permMod.MAX_AUTO_DENIALS_PER_SESSION, 16);
  assert.equal(permMod.MAX_AUTO_DENIALS_GLOBAL, 64);
  assert.equal(permMod.MAX_INTERNAL_BLOCKING_PERMISSIONS, 256);

  const broadcasts = [];
  const fakeWs = { readyState: 1, send: (raw) => { try { broadcasts.push(JSON.parse(raw)); } catch {} } };
  clients.add(fakeWs);

  const app = express();
  app.use(express.json());
  app.use('/api', permMod.default);
  const srv = http.createServer(app);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  const getPending = async () => (await (await fetch(`http://127.0.0.1:${port}/api/permissions/pending`)).json()).items;
  const heldReqs = [];

  try {
    // 2a) 外部 HTTP 池挂满 64 条
    for (let i = 0; i < 64; i += 1) {
      const req = http.request({
        host: '127.0.0.1', port, path: '/api/permissions/request', method: 'POST',
        headers: { 'Content-Type': 'application/json' }, agent: false,
      }, () => {});
      req.on('error', () => {});
      req.end(JSON.stringify({ toolName: 'Bash', toolInput: { command: `echo ${i}` }, sessionId: 'ext-pool' }));
      heldReqs.push(req);
    }
    for (let i = 0; i < 80; i += 1) {
      if ((await getPending()).filter((x) => x.sessionId === 'ext-pool').length === 64) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal((await getPending()).filter((x) => x.sessionId === 'ext-pool').length, 64);

    // 第 65 条外部请求立即 429 PENDING_LIMIT_EXCEEDED
    const r65 = await fetch(`http://127.0.0.1:${port}/api/permissions/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'Bash', toolInput: { command: 'echo 65' }, sessionId: 'ext-pool' }),
    });
    assert.equal(r65.status, 429);
    const b65 = await r65.json();
    assert.equal(b65.ok, false);
    assert.equal(b65.code, 'PENDING_LIMIT_EXCEEDED');

    // 同时主会话进程内阻塞池完全不受影响，照常弹卡与放行
    const pInternal = permMod.requestPermission({ toolName: 'Write', toolInput: { file_path: '/tmp/a' }, sessionId: 'main-live' });
    const mainCard = (await getPending()).find((x) => x.sessionId === 'main-live');
    assert.ok(mainCard, '外部池满时主会话阻塞卡不得被饿死');
    const rAllow = await fetch(`http://127.0.0.1:${port}/api/permissions/respond/${mainCard.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CGUI-Nonce': mainCard.nonce },
      body: JSON.stringify({ decision: 'allow', userConfirmed: true }),
    });
    assert.equal(rAllow.status, 200);
    assert.equal((await pInternal).decision, 'allow');

    // 清理外部池
    permMod.dropAllPending('测试清理');
    for (const r of heldReqs) { try { r.destroy(); } catch {} }
    heldReqs.length = 0;

    // 2b) auto_denial 单会话 16（大小写归一）+ 保护他会话 B + 跳过 resolving
    let releaseResolving;
    const resolvingGate = new Promise((r) => { releaseResolving = r; });
    const cardB = permMod.requestAutoDenialCard({ sessionId: 'sess-B', toolName: 'Bash', toolInput: { command: 'b' } });
    const cardA0 = permMod.requestAutoDenialCard(
      { sessionId: 'Sess-A', toolName: 'Bash', toolInput: { command: 'a0' } },
      { onRespond: async () => { await resolvingGate; return { autoContinue: false }; } },
    );
    // 让 cardA0 进入 resolving 态
    const a0Pending = (await getPending()).find((x) => x.id === cardA0.id);
    const pResolvingA0 = fetch(`http://127.0.0.1:${port}/api/permissions/respond/${cardA0.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CGUI-Nonce': a0Pending.nonce },
      body: JSON.stringify({ decision: 'allow', userConfirmed: true }),
    });
    await new Promise((r) => setTimeout(r, 30));

    // 继续塞入 16 张 Sess-A / sess-a（共 17 张含 cardA0）→ 最旧的非 resolving 卡 cardA1 被 FIFO 淘汰，cardA0（resolving）和 cardB 均存活！
    const aCards = [cardA0];
    for (let i = 1; i <= 16; i += 1) {
      aCards.push(permMod.requestAutoDenialCard({
        sessionId: i % 2 === 0 ? 'SESS-A' : 'sess-a',
        toolName: 'Bash',
        toolInput: { command: `a${i}` },
      }));
    }
    const itemsAfterA = await getPending();
    const aAlive = itemsAfterA.filter((x) => x.kind === 'auto_denial' && x.sessionId.toLowerCase() === 'sess-a');
    assert.equal(aAlive.length, 16, '单会话 auto_denial 上限为 16');
    assert.ok(aAlive.some((x) => x.id === cardA0.id), '正在 resolving 的最旧卡不得被 FIFO 淘汰');
    assert.equal(aAlive.some((x) => x.id === aCards[1].id), false, '最旧的非 resolving 卡应被 FIFO 淘汰');
    assert.ok(itemsAfterA.some((x) => x.id === cardB.id), '会话 A 淘汰绝不误删会话 B 的卡片');
    assert.ok(broadcasts.some((b) => b.type === 'permission:resolved' && b.id === aCards[1].id && b.decision === 'superseded'), 'FIFO 淘汰须广播 superseded');
    releaseResolving();
    await pResolvingA0;

    // 2c) 空 sessionId 的 auto_denial 直接进入全局 64 池，不计单会话 16
    permMod.dropAllPending('测试清理2');
    for (let i = 0; i < 20; i += 1) {
      permMod.requestAutoDenialCard({ sessionId: null, toolName: 'Bash', toolInput: { command: `null-${i}` } });
    }
    assert.equal((await getPending()).filter((x) => x.kind === 'auto_denial').length, 20, '空 sessionId 不受单会话 16 限制');
    for (let i = 20; i < 70; i += 1) {
      permMod.requestAutoDenialCard({ sessionId: null, toolName: 'Bash', toolInput: { command: `null-${i}` } });
    }
    assert.equal((await getPending()).filter((x) => x.kind === 'auto_denial').length, 64, '全局 auto_denial 须封顶 64 并 FIFO 淘汰');

    // 2d) 池 3 进程内阻塞池上限 256 Fail-Closed
    permMod.dropAllPending('测试清理3');
    const internalPs = [];
    for (let i = 0; i < 256; i += 1) {
      internalPs.push(permMod.requestPermission({ toolName: 'Bash', toolInput: { command: `i${i}` }, sessionId: 's-256' }));
    }
    const over257 = await permMod.requestPermission({ toolName: 'Bash', toolInput: { command: 'i257' }, sessionId: 's-256' });
    assert.equal(over257.decision, 'deny', '阻塞池第 257 条应 Fail-Closed 立即拒绝');
    assert.equal((await getPending()).length, 256);
    permMod.dropAllPending('测试清理4');
    await Promise.all(internalPs);
  } finally {
    permMod.dropAllPending('清理');
    for (const r of heldReqs) { try { r.destroy(); } catch {} }
    clients.delete(fakeWs);
    srv.close();
  }
});

// ── 3. 看门狗结算钩子过滤：仅人工应答/切档重裁阻塞卡及 cu-access 人工结算触发，系统撤卡与 auto_denial 绝不触发 ──
await check('结算钩子精准过滤：人工应答/切档重裁阻塞卡与 cu-access 触发，停服/停止/abort/auto_denial/cancelled 不触发', async () => {
  const permMod = await import(pathToFileURL(path.join(ROOT, 'server/routes/permissions.js')).href);
  const cuMod = await import(pathToFileURL(path.join(ROOT, 'server/computer-use/cu-access.js')).href);

  const permSettled = [];
  const unsubPerm = permMod.registerPermissionSettledHook((info) => permSettled.push(info));
  const cuSettled = [];
  const unsubCu = cuMod.registerCuAccessSettledHook((info) => cuSettled.push(info));

  const app = express();
  app.use(express.json());
  app.use('/api', permMod.default);
  const srv = http.createServer(app);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const getPending = async () => (await (await fetch(`http://127.0.0.1:${port}/api/permissions/pending`)).json()).items;

  try {
    // a) 人工放行阻塞卡 → 触发
    const p1 = permMod.requestPermission({ toolName: 'Bash', toolInput: {}, sessionId: 's-hook-1' });
    const c1 = (await getPending()).find((x) => x.sessionId === 's-hook-1');
    await fetch(`http://127.0.0.1:${port}/api/permissions/respond/${c1.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CGUI-Nonce': c1.nonce },
      body: JSON.stringify({ decision: 'allow', userConfirmed: true }),
    });
    await p1;
    assert.equal(permSettled.length, 1);
    assert.equal(permSettled[0].source, 'user');

    // b) 切档重裁（含 deny 与 allow）→ 触发
    const p2 = permMod.requestPermission({ toolName: 'Bash', toolInput: {}, sessionId: 's-hook-2' });
    permMod.resolvePendingForSession('s-hook-2', () => ({ decision: 'deny', reason: '切 dontAsk' }));
    await p2;
    assert.equal(permSettled.length, 2);
    assert.equal(permSettled[1].source, 'mode_switch');

    // c) auto_denial 人工应答、dropPendingForSession、dropPendingForProc、dropAllPending、signal.abort → 绝不触发
    const ad = permMod.requestAutoDenialCard({ sessionId: 's-hook-ad', toolName: 'Bash', toolInput: {} }, { onRespond: async () => ({ autoContinue: false }) });
    const cad = (await getPending()).find((x) => x.id === ad.id);
    await fetch(`http://127.0.0.1:${port}/api/permissions/respond/${ad.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CGUI-Nonce': cad.nonce },
      body: JSON.stringify({ decision: 'deny', userConfirmed: true }),
    });
    const ac = new AbortController();
    const pAbort = permMod.requestPermission({ toolName: 'Bash', toolInput: {}, sessionId: 's-hook-ab', signal: ac.signal });
    ac.abort();
    await pAbort;
    const pDropSess = permMod.requestPermission({ toolName: 'Bash', toolInput: {}, sessionId: 's-hook-ds' });
    permMod.dropPendingForSession('s-hook-ds');
    await pDropSess;
    const pDropAll = permMod.requestPermission({ toolName: 'Bash', toolInput: {}, sessionId: 's-hook-da' });
    permMod.dropAllPending('停服');
    await pDropAll;
    assert.equal(permSettled.length, 2, 'auto_denial / abort / dropSession / dropAllPending 绝不得触发看门狗刷新');

    // d) cu-access: deny / session 触发，cancelled 绝不触发
    const tokMap = new Map([['t1', 's-cu-1']]);
    const svc = cuMod.createCuAccessService({
      readState: () => ({ enabled: true }),
      readGrants: () => ({ version: 2, apps: {}, clipboard: { granted: false }, browserProfile: { granted: false }, foreground: { granted: false } }),
      listInstalledApps: () => [],
      verifyToken: (t) => (tokMap.has(t) ? { sessionId: tokMap.get(t) } : null),
      grantTokenMatches: () => true,
      broadcast: () => {},
      log: () => {},
    });
    const pCu1 = svc.handleRequest({ token: 't1', body: { clipboard: true, reason: 'deny-test' } });
    await new Promise((r) => setTimeout(r, 10));
    await svc.respond(svc.listPending('s-cu-1')[0].id, 'deny');
    await pCu1;
    assert.equal(cuSettled.length, 1);
    assert.equal(cuSettled[0].decision, 'deny');

    const acCu = new AbortController();
    const pCu2 = svc.handleRequest({ token: 't1', body: { browserProfile: true, reason: 'cancel-test' }, signal: acCu.signal });
    await new Promise((r) => setTimeout(r, 10));
    acCu.abort();
    await pCu2;
    assert.equal(cuSettled.length, 1, 'cu-access cancelled 绝不得触发看门狗刷新');
  } finally {
    unsubPerm();
    unsubCu();
    permMod.dropAllPending('清理');
    srv.close();
  }
});

// ── 4. 下游 403 LOCAL_ONLY 双检、ExitPlanMode 非人工撤卡文案与 dropAllPending 清理 auto-denial 状态 ──
await check('下游 403 LOCAL_ONLY 双检、ExitPlanMode 非人工撤卡文案与 dropAllPending 全清 auto-denial 状态', async () => {
  const permMod = await import(pathToFileURL(path.join(ROOT, 'server/routes/permissions.js')).href);
  const cuRouteMod = await import(pathToFileURL(path.join(ROOT, 'server/routes/computer-use-access.js')).href);
  const autoDenialMod = await import(pathToFileURL(path.join(ROOT, 'server/services/auto-denial.js')).href);
  const chatMod = await import(pathToFileURL(path.join(ROOT, 'server/routes/chat.js')).href);

  const app = express();
  app.use(express.json());
  app.use('/api', permMod.default);
  app.use('/api', cuRouteMod.default);
  const srv = http.createServer(app);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  try {
    // a) 携带代理转发头模拟非本机（含 CF-Ray 及 6 类反代头含空值头）→ 两条端点均直接 403 { ok: false, code: 'LOCAL_ONLY' }
    for (const hdrs of [
      { 'X-Forwarded-For': '203.0.113.10', 'CF-Ray': 'fake-ray' },
      { 'X-Forwarded-For': '198.51.100.26' },
      { 'X-Forwarded-Host': 'evil.example' },
      { 'X-Forwarded-Proto': 'https' },
      { 'True-Client-IP': '198.51.100.27' },
      { 'X-Real-IP': '' },
    ]) {
      for (const p of ['/api/permissions/request', '/api/computer-use/access/request']) {
        const r = await fetch(`http://127.0.0.1:${port}${p}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...hdrs },
          body: JSON.stringify({ toolName: 'Bash', clipboard: true, reason: 'test' }),
        });
        assert.equal(r.status, 403, `${p} 非本机必须返 403`);
        const body = await r.json();
        assert.equal(body.ok, false, `${p} 403 须带 ok: false`);
        assert.equal(body.code, 'LOCAL_ONLY', `${p} 403 须带 code: LOCAL_ONLY`);
      }
    }

    // a2) requestPermission onAbort 统一返 decision: 'deny'（与快速路径/requestCard 一致）
    const abortCtrl = new AbortController();
    const pOnAbort = permMod.requestPermission({ toolName: 'Bash', toolInput: {}, sessionId: 's-abort-deny', signal: abortCtrl.signal });
    abortCtrl.abort();
    const abortRes = await pOnAbort;
    assert.equal(abortRes.decision, 'deny', 'requestPermission onAbort 应统一返回 decision: deny');

    // b) ExitPlanMode：非人工系统撤卡原样返回原因（不误拼修订计划指引）；人工拒绝仍附修订指引
    const slot = {
      sessionId: 's-plan-msg', cwd: os.tmpdir(), guiMode: 'plan', effectiveMode: 'plan',
      headless: false, internalGuard: null, thirdPartyProvider: false, sessionAutoAllow: null,
      listeners: new Set(), earlyLines: [], history: [],
    };
    const cut = chatMod.makeCanUseTool(slot);
    const pPlanSys = cut('ExitPlanMode', { plan: 'p1' }, { toolUseID: 'tu-p1' });
    await new Promise((r) => setTimeout(r, 10));
    permMod.dropPendingForSession('s-plan-msg', { reason: '服务正在关闭' });
    const outSys = await pPlanSys;
    assert.equal(outSys.behavior, 'deny');
    assert.equal(outSys.message, '服务正在关闭', '非人工系统撤卡不得附修订重新提交 ExitPlanMode 指引');

    const pPlanUser = cut('ExitPlanMode', { plan: 'p2' }, { toolUseID: 'tu-p2' });
    await new Promise((r) => setTimeout(r, 10));
    const items = (await (await fetch(`http://127.0.0.1:${port}/api/permissions/pending`)).json()).items;
    const planCard = items.find((x) => x.sessionId === 's-plan-msg');
    await fetch(`http://127.0.0.1:${port}/api/permissions/respond/${planCard.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CGUI-Nonce': planCard.nonce },
      body: JSON.stringify({ decision: 'deny', reason: '补充测试步骤', userConfirmed: true }),
    });
    const outUser = await pPlanUser;
    assert.equal(outUser.behavior, 'deny');
    assert.ok(outUser.message.includes('补充测试步骤') && outUser.message.includes('再次调用 ExitPlanMode'), '人工拒绝应保留修订指引');

    // c) dropAllPending 同步清空 auto-denial.js 状态
    autoDenialMod.grantOneTimeAutoAllow('s-ad-drop', 'Bash', { command: 'ls' }, { denialId: 'd-1' });
    autoDenialMod.issueContinuationTicket('s-ad-drop', { denialId: 'd-1', fp: 'fp-1', toolName: 'Bash', toolUseId: 'tu-1' });
    permMod.dropAllPending('停服清理');
    assert.equal(autoDenialMod.consumeOneTimeAutoAllow('s-ad-drop', 'Bash', { command: 'ls' }).matched, false, 'dropAllPending 须清理一次性放行令牌');
    assert.equal(autoDenialMod.peekContinuationTicket('s-ad-drop', 'd-1').ok, false, 'dropAllPending 须清理续跑票据');
  } finally {
    permMod.dropAllPending('清理');
    srv.close();
  }
});

// ── 5. R1 安全重要-1：applyStop（含后台任务保活态与排除无操作分支）及 closePersistentForSession（大小写归一）同步取消 cu-access 且零惰性初始化 ──
await check('applyStop（含后台任务保活态）与 closePersistentForSession（大小写差异 sid）同步取消 cu-access 卡且零惰性初始化', async () => {
  const cuMod = await import(pathToFileURL(path.join(ROOT, 'server/computer-use/cu-access.js')).href);
  const chatMod = await import(pathToFileURL(path.join(ROOT, 'server/routes/chat.js')).href);

  // 1) 未初始化单例时零副作用直返
  cuMod.setCuAccessServiceForTests(null);
  assert.equal(cuMod.cancelCuAccessForTurn('s-lazy-none'), undefined);
  assert.equal(cuMod.cleanupCuAccessForSession('s-lazy-none'), undefined);
  assert.equal(cuMod.pendingCuAccessCount('s-lazy-none'), 0);

  // 2) 挂接测试用 cu-access 单例
  const tokMap = new Map([
    ['t-stop-bg', 'Sess-Stop-Bg'],
    ['t-noop', 'Sess-Noop-Idle'],
    ['t-close', 'Sess-Close-Case'],
  ]);
  const svc = cuMod.createCuAccessService({
    readState: () => ({ enabled: true }),
    readGrants: () => ({ version: 2, apps: {}, clipboard: { granted: false }, browserProfile: { granted: false }, foreground: { granted: false } }),
    listInstalledApps: () => [],
    verifyToken: (t) => (tokMap.has(t) ? { sessionId: tokMap.get(t) } : null),
    grantTokenMatches: () => true,
    broadcast: () => {},
    log: () => {},
  });
  cuMod.setCuAccessServiceForTests(svc);

  try {
    // 2a) 活跃回合存在 shell 后台任务（非 hard 停止保留 shell），同时阻塞在 cu-access 申请 → applyStop 须同步立即取消 cu-access 卡
    const pBgCu = svc.handleRequest({ token: 't-stop-bg', body: { clipboard: true, reason: 'bg-task-cu' } });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(cuMod.pendingCuAccessCount('sess-stop-bg'), 1);

    const bgSlot = {
      sessionId: 'sess-stop-bg',
      idle: false,
      closing: false,
      pumpEnded: false,
      exitCode: null,
      turnEpoch: 1,
      liveTasks: new Map([['sh-1', { kind: 'shell', epoch: 1, createdAt: Date.now() }]]),
      query: { interrupt: () => Promise.resolve(), stopTask: () => Promise.resolve() },
      input: { close() {} },
      abort: new AbortController(),
    };
    const stopRes = chatMod.applyStop(bgSlot, 'pid-bg-1', { hard: false, allTasks: false });
    if (bgSlot.stopTimer) { clearTimeout(bgSlot.stopTimer); bgSlot.stopTimer = null; }
    assert.equal(stopRes.ok, true);
    const bgCuOut = await pBgCu;
    assert.equal(bgCuOut.denied[0].reason, 'cancelled', '活跃回合含后台 shell 时 applyStop 须同步取消 cu-access 卡');
    assert.equal(cuMod.pendingCuAccessCount('Sess-Stop-Bg'), 0);

    // 2b) 保活无操作分支（idle + 仅 shell 任务、无 stoppableTasks）→ applyStop 不应误取消 cu-access 卡
    const pNoopCu = svc.handleRequest({ token: 't-noop', body: { clipboard: true, reason: 'noop-keepalive' } });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(cuMod.pendingCuAccessCount('Sess-Noop-Idle'), 1);
    const idleShellSlot = {
      sessionId: 'Sess-Noop-Idle',
      idle: true,
      closing: false,
      pumpEnded: false,
      exitCode: null,
      turnEpoch: 1,
      liveTasks: new Map([['sh-2', { kind: 'shell', epoch: 1, createdAt: Date.now() }]]),
      query: { interrupt: () => Promise.resolve(), stopTask: () => Promise.resolve() },
      input: { close() {} },
      abort: new AbortController(),
    };
    const noopRes = chatMod.applyStop(idleShellSlot, 'pid-noop-1', { hard: false, allTasks: false });
    assert.equal(noopRes.ok, true);
    assert.equal(cuMod.pendingCuAccessCount('Sess-Noop-Idle'), 1, 'idle 仅 shell 保活无操作分支不得误取消 cu-access 卡');
    svc.handleTurnStopped('Sess-Noop-Idle');
    await pNoopCu;

    // 2c) closePersistentForSession 传入大小写不同 sessionId → 同步清理 cu-access 未决卡与会话级授权
    svc.addSessionGrant('Sess-Close-Case', { kind: 'clipboard' });
    const pCloseCu = svc.handleRequest({ token: 't-close', body: { browserProfile: true, reason: 'close-session-case' } });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(cuMod.pendingCuAccessCount('SESS-CLOSE-CASE'), 1);
    await chatMod.closePersistentForSession('sess-close-case');
    const closeOut = await pCloseCu;
    assert.equal(closeOut.denied[0].reason, 'cancelled', 'closePersistentForSession 须同步取消大小写变体 sid 的 cu-access 卡');
    assert.equal(cuMod.pendingCuAccessCount('Sess-Close-Case'), 0);
    assert.equal(svc.listSessionGrants('Sess-Close-Case').length, 0, 'closePersistentForSession 须同步清理会话级授权');
  } finally {
    cuMod.setCuAccessServiceForTests(null);
  }
});

// ── 6. R1 安全重要-2：真实 server/index.js 中间件栈，本地回环携反代头发送畸形 JSON 恒在 jsonParser 之前返 403 LOCAL_ONLY + 审计 ──
await check('server/index.js 前置门禁：本地回环携反代头发送畸形 JSON 到两条长挂起端点恒返 403 LOCAL_ONLY（绝不返 400）并记审计', async () => {
  const getFreePort = () => new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
  const RESERVED = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);
  let port = await getFreePort();
  while (RESERVED.has(port)) port = await getFreePort();

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r358-prejson-'));
  fs.mkdirSync(path.join(tmpHome, '.claude-gui'), { recursive: true });
  fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });

  const env = { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome, PORT: String(port), CGUI_DISABLE_FILE_WATCHER: '1' };
  delete env.CGUI_TAURI;
  const child = spawn(process.execPath, [path.join(ROOT, 'server/index.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    let healthy = false;
    for (let i = 0; i < 80; i += 1) {
      try {
        const h = await fetch(`http://127.0.0.1:${port}/api/health`);
        if (h.ok) { healthy = true; break; }
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(healthy, true, '隔离后端应成功启动');

    const rawMalformed = '{bad json truncated...';
    const cases = [
      { endpoint: '/api/permissions/request', headers: { 'X-Forwarded-For': '198.51.100.88' } },
      { endpoint: '/api/permissions/request', headers: { 'X-Forwarded-Host': 'proxy.example.com' } },
      { endpoint: '/api/computer-use/access/request', headers: { 'X-Forwarded-For': '198.51.100.89' } },
      { endpoint: '/api/computer-use/access/request', headers: { 'X-Forwarded-Proto': 'https' } },
      { endpoint: '/api/computer-use/access/request', headers: { 'True-Client-IP': '198.51.100.90' } },
      { endpoint: '/api/permissions/request', headers: { 'X-Real-IP': '' } },
      { endpoint: '/api/permissions/request', headers: { 'CF-Ray': 'r358-cf-only-1' } },
      { endpoint: '/api/computer-use/access/request', headers: { 'CF-Ray': 'r358-cf-only-2' } },
    ];
    for (const c of cases) {
      const r = await fetch(`http://127.0.0.1:${port}${c.endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...c.headers },
        body: rawMalformed,
      });
      assert.equal(r.status, 403, `${c.endpoint} (${Object.keys(c.headers).join(',')}) 畸形 JSON 必须先于 jsonParser 返 403 而非 400`);
      assert.match(String(r.headers.get('cache-control') || ''), /no-store/i);
      const j = await r.json();
      assert.equal(j.ok, false);
      assert.equal(j.code, 'LOCAL_ONLY');
    }

    // 审计环须记录对应 local_only_blocked 事件
    const auditRes = await fetch(`http://127.0.0.1:${port}/api/tunnel/audit`);
    assert.equal(auditRes.status, 200);
    const auditBody = await auditRes.json();
    const blocked = (auditBody.events || []).filter((e) => e.event === 'local_only_blocked');
    assert.ok(blocked.length >= cases.length, `审计日志应至少记录 ${cases.length} 条 local_only_blocked，实际 ${blocked.length}`);
  } finally {
    try { child.kill('SIGTERM'); } catch {}
    await new Promise((resolve) => {
      const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 3000);
      child.once('exit', () => { clearTimeout(t); resolve(); });
    });
    try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch {}
  }
});

// ── 7. R2 安全重要-1 & 建议-1：turnEnd/processEnded 同会话存活槽位保护防误杀 + sessionCliPids 大小写归一 ──
await check('turnEnd/processEnded 存活槽位保护（并发冷启 aborted / 旧槽退出均不误杀）与 sessionCliPids 大小写归一', async () => {
  const cuMod = await import(pathToFileURL(path.join(ROOT, 'server/computer-use/cu-access.js')).href);
  const cuRouteMod = await import(pathToFileURL(path.join(ROOT, 'server/routes/computer-use-access.js')).href);
  const chatMod = await import(pathToFileURL(path.join(ROOT, 'server/routes/chat.js')).href);

  // 1) sessionCliPids 大小写归一
  const fakeProcs = new Map([
    ['p1', { sessionId: 'Sess-Case-Cli', cliPid: 12345 }],
    ['p2', { sessionId: 'sess-case-cli', cliPid: 23456 }],
    ['p3', { sessionId: 'other-sess', cliPid: 99999 }],
  ]);
  assert.deepEqual(chatMod.sessionCliPids('SESS-CASE-CLI', fakeProcs), [12345, 23456], 'sessionCliPids 须大小写不敏感匹配');
  assert.deepEqual(chatMod.sessionCliPids('  ', fakeProcs), []);

  // 2) 活跃槽 slot1 挂起 cu-access 卡并持有会话级授权与 recentModes
  const tokMap = new Map([['t-live', 'Sess-Live-Guard']]);
  const svc = cuMod.createCuAccessService({
    readState: () => ({ enabled: true }),
    readGrants: () => ({ version: 2, apps: {}, clipboard: { granted: false }, browserProfile: { granted: false }, foreground: { granted: false } }),
    listInstalledApps: () => [],
    verifyToken: (t) => (tokMap.has(t) ? { sessionId: tokMap.get(t) } : null),
    grantTokenMatches: () => true,
    broadcast: () => {},
    log: () => {},
  });
  const modesMap = new Map();
  let activeSnapshot = [
    { pid: 'slot-1', sessionId: 'Sess-Live-Guard', pumpEnded: false, exitCode: null },
    { pid: 'slot-old', sessionId: 'sess-live-guard', pumpEnded: true, exitCode: 0 },
  ];
  const hooks = cuRouteMod.createCuAccessLifecycleHooks({
    listProcesses: () => activeSnapshot,
    getService: () => svc,
    modesMap,
  });

  hooks.turnStart({ sessionId: 'Sess-Live-Guard', params: { guiMode: 'acceptEdits' } });
  svc.addSessionGrant('Sess-Live-Guard', { kind: 'clipboard' });
  const pCard = svc.handleRequest({ token: 't-live', body: { browserProfile: true, reason: 'slot1-cu-card' } });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(svc.countPendingForSession('sess-live-guard'), 1);

  // 2a) 并发冷启 aborted（procId: null）→ slot-1 存活，绝不得误杀卡/授权/recentModes
  hooks.processEnded({ procId: null, sessionId: 'sess-live-guard', reason: 'aborted' });
  assert.equal(svc.countPendingForSession('Sess-Live-Guard'), 1, '并发冷启 aborted 不得误杀存活槽的 cu-access 卡');
  assert.equal(svc.listSessionGrants('Sess-Live-Guard').length, 1, '并发冷启 aborted 不得清空存活槽的会话级授权');
  assert.equal(modesMap.get('sess-live-guard'), 'acceptEdits', '并发冷启 aborted 不得清空 recentModes');

  // 2b) 旧槽 exit（procId: 'slot-old'）→ slot-1 仍存活，绝不得误杀
  hooks.processEnded({ procId: 'slot-old', sessionId: 'SESS-LIVE-GUARD', reason: 'exit' });
  assert.equal(svc.countPendingForSession('Sess-Live-Guard'), 1, '旧槽 exit 不得误杀存活槽的 cu-access 卡');
  assert.equal(svc.listSessionGrants('Sess-Live-Guard').length, 1);

  // 2c) 旧槽 turnEnd stopped（pid: 'slot-old'）→ slot-1 仍存活，绝不得误杀
  hooks.turnEnd({ pid: 'slot-old', sessionId: 'sess-live-guard', outcome: 'stopped' });
  assert.equal(svc.countPendingForSession('Sess-Live-Guard'), 1, '旧槽 turnEnd stopped 不得误杀存活槽的 cu-access 卡');

  // 2d) 唯一存活槽 slot-1 退出（pumpEnded: true）→ 正常撤卡并清会话授权与 recentModes
  activeSnapshot = [
    { pid: 'slot-1', sessionId: 'Sess-Live-Guard', pumpEnded: true, exitCode: 0 },
  ];
  hooks.processEnded({ procId: 'slot-1', sessionId: 'Sess-Live-Guard', reason: 'exit' });
  const out = await pCard;
  assert.equal(out.denied[0].reason, 'cancelled', '唯一槽退出应正常取消 cu-access 卡');
  assert.equal(svc.countPendingForSession('Sess-Live-Guard'), 0);
  assert.equal(svc.listSessionGrants('Sess-Live-Guard').length, 0);
  assert.equal(modesMap.has('sess-live-guard'), false);
});

console.log(failed ? `\n${passed} passed, ${failed} failed` : `\n全部通过 (${passed}/${passed})`);
process.exit(failed ? 1 : 0);
