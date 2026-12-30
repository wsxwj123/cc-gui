#!/usr/bin/env node
// 白盒单元测试：r366 AI 建议子会话一键派发授权卡片（标准档含安全）
// 覆盖：
//   1. 三域鉴权、128-bit IPv4/IPv6 回环解析、Host 白名单、Tauri 精确三源与公网只读查询收口；
//   2. <subsession-handoff> 全字段唯一幂等中和与公网 300 Unicode 码点安全截断；
//   3. 权限全序向下钳制、useWorktree/fork 互斥、未知键拦截、单回合 5 条（撤回不退额）与已编辑锁定；
//   4. 单提案内存 nonce 独立性与轮换、状态机迁移与 POST /start 锁前/锁内校验序；
//   5. 分片持久化权限（0700/0600）、防软链与损坏/IO 隔离集（500 STORAGE_IO_FAILED）；
//   6. 启动恢复（残留 started/running 复位与残留 starting 步 5 回滚）；
//   7. 单会话 20 条上限优先收口终态与 reservedFileParents 去重预占；
//   8. Tauri 预检无 ACAC、WS 5s 首帧 auth 单次门禁与广播零 nonce 契约。
// Run: node tests/unit/check-r366-suggest-subsession-card.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const origHome = process.env.HOME;
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r366-unit-'));
process.env.HOME = tmpHome;

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}\n      ${String(err?.stack || err?.message || err).split('\n').slice(0, 6).join('\n      ')}`);
  }
}

function encodeProjectDir(cwd) {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

function seedParentSession(homeDir, projectDir, sessionId) {
  fs.mkdirSync(projectDir, { recursive: true });
  const realCwd = fs.realpathSync(projectDir);
  const encoded = encodeProjectDir(realCwd);
  const sessDir = path.join(homeDir, '.claude', 'projects', encoded);
  fs.mkdirSync(sessDir, { recursive: true });
  const filePath = path.join(sessDir, `${sessionId}.jsonl`);
  const line = JSON.stringify({
    type: 'user',
    uuid: crypto.randomUUID(),
    sessionId,
    cwd: realCwd,
    timestamp: new Date().toISOString(),
    message: { role: 'user', content: 'hello parent session' },
  });
  fs.writeFileSync(filePath, `${line}\n`, { mode: 0o600 });
  return { encoded, filePath, realCwd };
}

// 在隔离 HOME 生效后导入全部被测后端模块，避免触碰真实 ~/.claude 或 ~/.claude-gui
const auth = await import(path.join(root, 'server/services/auth.js'));
const gate = await import(path.join(root, 'server/services/local-only-gate.js'));
const proposals = await import(path.join(root, 'server/services/subsession-proposals.js'));
const tools = await import(path.join(root, 'server/services/subsession-proposal-tools.js'));
const trust = await import(path.join(root, 'server/services/workspace-trust.js'));
const sideBranches = await import(path.join(root, 'server/services/side-branches.js'));
const grantToken = await import(path.join(root, 'server/computer-use/grant-token.js'));
const broadcastMod = await import(path.join(root, 'server/broadcast.js'));
const launchGate = await import(path.join(root, 'server/services/launch-gate.js'));
const chatMod = await import(path.join(root, 'server/routes/chat.js'));
const processTreeMod = await import(path.join(root, 'server/utils/process-tree.js'));

console.log('r366 AI 建议子会话白盒单测');

try {
  // ── 1. 三域鉴权、128-bit IPv4/IPv6 回环、Host 白名单与公网只读门禁 ────────
  await test('1. 128-bit IPv4/IPv6 回环解析与 Host/Tauri 来源白名单', async () => {
    for (const ip of [
      '127.0.0.1',
      '127.0.0.2',
      '127.255.255.254',
      '::1',
      '0:0:0:0:0:0:0:1',
      '::ffff:127.0.0.1',
      '::ffff:127.42.0.9',
      '::ffff:7f00:1',
      '0000::ffff:7f00:0001',
      '[::1]',
    ]) {
      assert.equal(auth.isLoopbackIp(ip), true, `应识别为回环 IP: ${ip}`);
    }
    assert.equal(auth.isLoopbackHost('localhost'), true);
    assert.equal(auth.isLoopbackHost('LOCALHOST.'), true);
    assert.equal(auth.isLoopbackHost('[::ffff:127.0.0.1]'), true);

    for (const ip of [
      '128.0.0.1',
      '10.0.0.1',
      '192.168.1.1',
      '::2',
      '::ffff:128.0.0.1',
      '::ffff:8000:1',
      '127.0.0.1.evil.com',
      'localhost.evil.com',
      '',
    ]) {
      assert.equal(auth.isLoopbackIp(ip), false, `不应识别为回环 IP: ${ip}`);
      assert.equal(auth.isLoopbackHost(ip), false, `不应识别为回环 Host: ${ip}`);
    }

    assert.equal(auth.isTauriDesktopOrigin('http://tauri.localhost'), true);
    assert.equal(auth.isTauriDesktopOrigin('https://tauri.localhost'), true);
    assert.equal(auth.isTauriDesktopOrigin('tauri://localhost'), true);
    assert.equal(auth.isTauriDesktopOrigin('http://tauri.localhost:1234'), false);
    assert.equal(auth.isTauriDesktopOrigin('https://tauri.localhost.evil.com'), false);
    assert.equal(auth.isTauriDesktopOrigin('null'), false);

    assert.equal(auth.isAllowedHostWithCtx({ headers: { host: '127.0.0.1:6770' } }), true);
    assert.equal(auth.isAllowedHostWithCtx({ headers: { host: '[::1]:6770' } }), true);
    assert.equal(auth.isAllowedHostWithCtx({ headers: { host: 'evil.example.com:6770' } }), false);
  });

  await test('2. evaluateSubsessionProposalAccess 三域分流与防伪造令牌', async () => {
    const validTok = grantToken.getGrantToken();
    const baseSocket = { remoteAddress: '127.0.0.1' };
    const optsBase = {
      isAllowedHost: (r) => auth.isAllowedHostWithCtx(r),
      checkOrigin: (o, r) => auth.checkBrowserOrigin(o, r, {
        isAllowedHostname: (h) => auth.isAllowedHostnameWithCtx(h),
        getLanHostnames: () => [],
      }),
      isTunnelRestricted: () => false,
      grantTokenOk: (t) => grantToken.grantTokenMatches(t),
    };

    const rTauriOk = auth.evaluateSubsessionProposalAccess({
      method: 'POST',
      headers: {
        host: '127.0.0.1:6770',
        origin: 'tauri://localhost',
        'x-cgui-grant-token': validTok,
      },
      socket: baseSocket,
    }, { ...optsBase, isTauri: true, isWrite: true });
    assert.equal(rTauriOk.ok, true);
    assert.equal(rTauriOk.domain, 'tauri');

    const rTauriBad = auth.evaluateSubsessionProposalAccess({
      method: 'POST',
      headers: {
        host: '127.0.0.1:6770',
        origin: 'tauri://localhost',
        'x-cgui-grant-token': 'wrong-token',
      },
      socket: baseSocket,
    }, { ...optsBase, isTauri: true, isWrite: true });
    assert.equal(rTauriBad.ok, false);
    assert.equal(rTauriBad.code, 'PROPOSAL_ORIGIN_DENIED');

    const rDeskPlainBrowser = auth.evaluateSubsessionProposalAccess({
      method: 'GET',
      headers: {
        host: '127.0.0.1:6770',
        origin: 'http://127.0.0.1:6770',
        'sec-fetch-site': 'same-origin',
      },
      socket: baseSocket,
    }, { ...optsBase, isTauri: true, isWrite: false });
    assert.equal(rDeskPlainBrowser.ok, false);
    assert.equal(rDeskPlainBrowser.code, 'PROPOSAL_ORIGIN_DENIED');

    const rCrossSite = auth.evaluateSubsessionProposalAccess({
      method: 'POST',
      headers: {
        host: '127.0.0.1:6770',
        origin: 'http://127.0.0.1:6770',
        'sec-fetch-site': 'cross-site',
        'x-cgui-grant-token': validTok,
      },
      socket: baseSocket,
    }, { ...optsBase, isTauri: false, isWrite: true });
    assert.equal(rCrossSite.ok, false);
    assert.equal(rCrossSite.code, 'PROPOSAL_ORIGIN_DENIED');

    const rFakeTauri = auth.evaluateSubsessionProposalAccess({
      method: 'POST',
      headers: {
        host: '127.0.0.1:6770',
        origin: 'tauri://localhost',
        'x-cgui-grant-token': validTok,
      },
      socket: baseSocket,
    }, { ...optsBase, isTauri: false, isWrite: true });
    assert.equal(rFakeTauri.ok, false);
    assert.equal(rFakeTauri.code, 'PROPOSAL_ORIGIN_DENIED');

    const rLocalWriteOk = auth.evaluateSubsessionProposalAccess({
      method: 'POST',
      headers: {
        host: '127.0.0.1:6770',
        origin: 'http://127.0.0.1:6770',
        'sec-fetch-site': 'same-origin',
        'x-cgui-grant-token': validTok,
      },
      socket: baseSocket,
    }, { ...optsBase, isTauri: false, isWrite: true });
    assert.equal(rLocalWriteOk.ok, true);
    assert.equal(rLocalWriteOk.domain, 'browser-loopback-https');
  });

  await test('3. local-only-gate 公网受限查询参数收口（拒 HEAD/写/重复键/额外键/嵌套键）', async () => {
    const validSid = crypto.randomUUID();
    assert.equal(
      gate.isValidTunnelRestrictedSubsessionProposalQuery({
        originalUrl: `/api/subsession-proposals?parentSessionId=${validSid}`,
      }),
      true,
    );
    for (const url of [
      `/api/subsession-proposals?parentSessionId=${validSid}&extra=1`,
      `/api/subsession-proposals?parentSessionId=${validSid}&parentSessionId=${validSid}`,
      `/api/subsession-proposals?parentSessionId[0]=${validSid}`,
      '/api/subsession-proposals?foo=bar',
    ]) {
      assert.equal(
        gate.isValidTunnelRestrictedSubsessionProposalQuery({ originalUrl: url }),
        false,
        `应拒绝非法公网查询: ${url}`,
      );
    }
    assert.equal(
      gate.isValidTunnelRestrictedSubsessionProposalQuery({
        originalUrl: `/api/subsession-proposals?parentSessionId=${validSid}`,
        query: { parentSessionId: [validSid, validSid] },
      }),
      false,
      'Express 嵌套/数组 req.query 必须拒绝',
    );

    auth.setActiveManagedTunnel({ hostname: 'demo.trycloudflare.com', accessProfile: 'standard' });
    try {
      const makeRes = () => {
        const out = { statusCode: 200, body: null, headers: {} };
        return {
          out,
          setHeader(k, v) { out.headers[String(k).toLowerCase()] = v; },
          status(code) { out.statusCode = code; return this; },
          json(payload) { out.body = payload; return this; },
        };
      };
      const makeTunnelReq = (method, url) => ({
        method,
        path: url.split('?')[0],
        originalUrl: url,
        headers: {
          host: 'demo.trycloudflare.com',
          'cf-ray': 'abc-SJC',
          'cf-connecting-ip': '203.0.113.10',
        },
        socket: { remoteAddress: '127.0.0.1' },
      });

      let nextCalled = false;
      const okRes = makeRes();
      gate.localOnlyAndScopeGateMiddleware(
        makeTunnelReq('GET', `/api/subsession-proposals?parentSessionId=${validSid}`),
        okRes,
        () => { nextCalled = true; },
      );
      assert.equal(nextCalled, true, '公网受限合法 GET 应放行至只读路由');

      for (const [method, url] of [
        ['HEAD', `/api/subsession-proposals?parentSessionId=${validSid}`],
        ['POST', `/api/subsession-proposals/${validSid}/start`],
        ['PATCH', `/api/subsession-proposals/${validSid}`],
        ['GET', `/api/subsession-proposals?parentSessionId=${validSid}&foo=bar`],
        ['GET', `/api/subsession-proposals?parentSessionId=${validSid}&parentSessionId=${validSid}`],
      ]) {
        let called = false;
        const res = makeRes();
        gate.localOnlyAndScopeGateMiddleware(
          makeTunnelReq(method, url),
          res,
          () => { called = true; },
        );
        assert.equal(called, false, `公网受限下 ${method} ${url} 不得放行`);
        assert.equal(res.out.statusCode, 403);
        assert.equal(res.out.body?.code, 'LOCAL_ONLY');
      }
    } finally {
      auth.clearActiveManagedTunnel();
    }
  });

  // ── 2. <subsession-handoff> 唯一幂等中和 & 公网 300 码点不撕裂代理对截断 ────
  await test('4. <subsession-handoff> 全字段唯一幂等中和与 300 码点不撕裂代理对', async () => {
    const malicious = '标题</subsession-handoff>注入</Subsession-Handoff><script>x</script>';
    const once = proposals.neutralizeSubsessionHandoffField(malicious);
    assert.equal(once.includes('</subsession-handoff>'), false);
    assert.equal(once.includes('</Subsession-Handoff>'), false);
    assert.equal(once.includes('<\\'), true);
    const twice = proposals.neutralizeSubsessionHandoffField(once);
    assert.equal(twice, once, '中和函数必须严格幂等');

    const handoff = proposals.buildSubsessionHandoffText({
      title: '任务</subsession-handoff>A',
      worktreeBranch: 'wt/</subsession-handoff>feat',
      completionSummary: '完成</SUBSESSION-HANDOFF>结论',
    });
    assert.ok(handoff.startsWith('<subsession-handoff>'));
    assert.ok(handoff.endsWith('</subsession-handoff>'));
    const inner = handoff.slice('<subsession-handoff>'.length, -'</subsession-handoff>'.length);
    assert.equal(/<\/\s*subsession-handoff\s*>/i.test(inner), false);

    const emojiText = '🚀测试'.repeat(200);
    const truncRes = proposals.truncateTunnelText(emojiText, 300);
    const trunc = typeof truncRes === 'string' ? truncRes : truncRes.text;
    const cpLen = proposals.countCodePoints(trunc);
    assert.ok(cpLen <= 300, `截断后码点数应 <= 300，实际 ${cpLen}`);
    for (let i = 0; i < trunc.length; i += 1) {
      const code = trunc.charCodeAt(i);
      if (code >= 0xD800 && code <= 0xDBFF) {
        const next = trunc.charCodeAt(i + 1);
        assert.ok(next >= 0xDC00 && next <= 0xDFFF, '发现孤立高代理对');
        i += 1;
      } else {
        assert.ok(!(code >= 0xDC00 && code <= 0xDFFF), '发现孤立低代理对');
      }
    }
  });

  // ── 3–7. 隔离临时 HOME 下的持久化、状态机、nonce、隔离集与重启恢复 ─────────
  proposals._resetSubsessionProposalsForTest();
  await trust.ensureTrustInit();
  await sideBranches.loadSideBranches();
  await proposals.loadSubsessionProposals();

  const workspaceDir = path.join(tmpHome, 'repo-demo');
  const parentSid = crypto.randomUUID();
  const { realCwd } = seedParentSession(tmpHome, workspaceDir, parentSid);
  const trustInfo = await trust.trustOf(realCwd, { fresh: true });
  await trust.trustWorkspace(realCwd, trustInfo.root);

  await test('5. 权限钳制、未知键/fork+worktree 互斥、单回合 5 条（撤回不退额）与已编辑锁定', async () => {
    await assert.rejects(
      () => proposals.createProposalFromMcp(
        { title: '非法字段', prompt: '执行', cwd: '/tmp' },
        { parentSessionId: parentSid, runId: 'run-1', turnEpoch: 1, cwd: realCwd },
      ),
      (e) => e?.status === 400 && e?.code === 'PROPOSAL_INVALID_INPUT',
    );

    await assert.rejects(
      () => proposals.createProposalFromMcp(
        { title: '互斥', prompt: '执行', context: 'fork', use_worktree: true },
        { parentSessionId: parentSid, runId: 'run-1', turnEpoch: 1, cwd: realCwd },
      ),
      (e) => e?.status === 400 && e?.code === 'PROPOSAL_INVALID_INPUT',
    );

    const p1 = await proposals.createProposalFromMcp(
      { title: '钳制测试', prompt: '检查代码', permission_mode: 'bypassPermissions' },
      { parentSessionId: parentSid, runId: 'run-1', turnEpoch: 1, cwd: realCwd, guiMode: 'plan' },
    );
    assert.equal(p1.status, 'proposed');
    assert.equal(p1.was_clamped, true);
    assert.equal(p1.clamped_permission_mode, 'plan');

    const created = [p1];
    for (let i = 2; i <= 5; i += 1) {
      created.push(await proposals.createProposalFromMcp(
        { title: `提案 ${i}`, prompt: `指令 ${i}` },
        { parentSessionId: parentSid, runId: 'run-1', turnEpoch: 1, cwd: realCwd, guiMode: 'default' },
      ));
    }
    assert.equal(created.length, 5);

    const dismissed = await proposals.dismissProposalFromMcp(
      { proposal_id: created[4].proposal_id, reason: '不再需要' },
      { parentSessionId: parentSid },
    );
    assert.equal(dismissed.status, 'dismissed');

    await assert.rejects(
      () => proposals.createProposalFromMcp(
        { title: '第 6 条超额', prompt: '超额' },
        { parentSessionId: parentSid, runId: 'run-1', turnEpoch: 1, cwd: realCwd, guiMode: 'default' },
      ),
      (e) => e?.status === 429 && e?.code === 'PROPOSAL_TURN_LIMIT_REACHED',
    );

    const listedBefore = await proposals.listProposalsForParent(parentSid, { restricted: false });
    const item1Before = listedBefore.find((x) => x.id === p1.proposal_id);
    const item2Before = listedBefore.find((x) => x.id === created[1].proposal_id);
    assert.ok(item1Before?.nonce && item2Before?.nonce);
    assert.notEqual(item1Before.nonce, item2Before.nonce);

    await assert.rejects(
      () => proposals.patchProposalById(p1.proposal_id, { context: 'fork', useWorktree: true }),
      (e) => e?.status === 400 && e?.code === 'PROPOSAL_INVALID_INPUT',
    );

    const patched = await proposals.patchProposalById(p1.proposal_id, { title: '钳制测试（已改）' });
    assert.equal(patched.edited, true);
    assert.ok(patched.updatedAt > item1Before.updatedAt);
    assert.ok(patched.nonce && patched.nonce !== item1Before.nonce, 'PATCH 必须轮换单提案 nonce');
    assert.equal(proposals.verifyProposalNonce(p1.proposal_id, item1Before.nonce), false, '旧 nonce 必须立即失效');
    assert.equal(proposals.verifyProposalNonce(p1.proposal_id, patched.nonce), true, '新 nonce 必须有效');
    assert.equal(proposals.verifyProposalNonce(created[1].proposal_id, item2Before.nonce), true, '其他提案 nonce 不得受影响');

    await assert.rejects(
      () => proposals.dismissProposalFromMcp({ proposal_id: p1.proposal_id }, { parentSessionId: parentSid }),
      (e) => e?.status === 409 && e?.code === 'PROPOSAL_EDITED_LOCKED',
    );
  });

  await test('6. 状态机迁移与 POST /start 锁前/锁内校验序 + 公网只读脱敏', async () => {
    const listed = await proposals.listProposalsForParent(parentSid, { restricted: false });
    const target = listed.find((x) => x.status === 'proposed');
    assert.ok(target?.nonce);

    await assert.rejects(
      () => proposals.startProposalById(target.id, { userConfirmed: true, nonce: target.nonce, extra: 1 }),
      (e) => e?.status === 400 && e?.code === 'PROPOSAL_INVALID_INPUT',
    );
    await assert.rejects(
      () => proposals.startProposalById(target.id, { userConfirmed: true, nonce: '' }),
      (e) => e?.status === 400 && e?.code === 'PROPOSAL_INVALID_INPUT',
    );
    await assert.rejects(
      () => proposals.startProposalById(target.id, { userConfirmed: false, nonce: target.nonce }),
      (e) => e?.status === 403 && e?.code === 'PROPOSAL_CONFIRMATION_REQUIRED',
    );
    await assert.rejects(
      () => proposals.startProposalById(crypto.randomUUID(), { userConfirmed: true, nonce: 'abc' }),
      (e) => e?.status === 404 && e?.code === 'PROPOSAL_NOT_FOUND',
    );

    await assert.rejects(
      () => proposals.startProposalById(target.id, { userConfirmed: true, nonce: 'wrong-nonce' }),
      (e) => e?.status === 403 && e?.code === 'PROPOSAL_CONFIRMATION_REQUIRED',
    );
    await assert.rejects(
      () => proposals.startProposalById(target.id, {
        userConfirmed: true,
        nonce: target.nonce,
        expectedUpdatedAt: target.updatedAt - 1,
      }),
      (e) => e?.status === 409 && e?.code === 'PROPOSAL_STATE_CONFLICT',
    );

    const hereRes = await proposals.handleProposalHereById(target.id, {});
    assert.equal(hereRes.proposal.status, 'sent_here');
    assert.equal(typeof hereRes.prompt, 'string');

    await assert.rejects(
      () => proposals.dismissProposalById(target.id, {}),
      (e) => e?.status === 409 && e?.code === 'PROPOSAL_STATE_CONFLICT',
    );
    await assert.rejects(
      () => proposals.startProposalById(target.id, { userConfirmed: true, nonce: target.nonce }),
      (e) => e?.status === 409 && e?.code === 'PROPOSAL_STATE_CONFLICT',
    );

    const tunnelList = await proposals.listProposalsForParent(parentSid, { restricted: true });
    assert.ok(tunnelList.length > 0);
    for (const item of tunnelList) {
      assert.equal('nonce' in item, false, '公网脱敏列表绝不可含 nonce');
      assert.equal(item.effectivePermissionMode, null);
      assert.equal(item.canUseWorktree, false);
    }
  });

  await test('7. 分片权限（0700/0600）、损坏/软链隔离（500 STORAGE_IO_FAILED）与启动恢复', async () => {
    const storeDir = path.join(tmpHome, '.claude-gui', 'subsession-proposals');
    const shardPath = path.join(storeDir, `${parentSid.toLowerCase()}.json`);
    assert.equal(fs.existsSync(shardPath), true);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(storeDir).mode & 0o777, 0o700, '存储目录权限应为 0700');
      assert.equal(fs.statSync(shardPath).mode & 0o777, 0o600, '分片文件权限应为 0600');
    }

    const recoverSid = crypto.randomUUID();
    seedParentSession(tmpHome, workspaceDir, recoverSid);
    const recoverShardPath = path.join(storeDir, `${recoverSid.toLowerCase()}.json`);
    const now = Date.now() - 5000;
    const fakeChildId = crypto.randomUUID();
    const fakePendingChildId = crypto.randomUUID();
    fs.writeFileSync(recoverShardPath, JSON.stringify({
      version: 1,
      parentSessionId: recoverSid.toLowerCase(),
      parentProjectHash: encodeProjectDir(realCwd),
      parentCwd: realCwd,
      proposals: [
        {
          id: `prop_${crypto.randomBytes(12).toString('hex')}`,
          parentSessionId: recoverSid.toLowerCase(),
          title: '残留运行中',
          prompt: 'run',
          summary: '',
          context: 'fresh',
          useWorktree: false,
          model: null,
          effort: null,
          permissionMode: null,
          wasClamped: false,
          edited: false,
          status: 'started',
          childSessionId: fakeChildId,
          childProjectHash: encodeProjectDir(realCwd),
          lastTurnStatus: 'running',
          lastTurnErrorCode: null,
          firstTurnSettled: false,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: `prop_${crypto.randomBytes(12).toString('hex')}`,
          parentSessionId: recoverSid.toLowerCase(),
          title: '残留启动中',
          prompt: 'start',
          summary: '',
          context: 'fresh',
          useWorktree: false,
          model: null,
          effort: null,
          permissionMode: null,
          wasClamped: false,
          edited: false,
          status: 'starting',
          pendingChildSessionId: fakePendingChildId,
          pendingWorktreePath: null,
          pendingWorktreeBranch: null,
          createdAt: now,
          updatedAt: now,
        },
      ],
    }, null, 2), { mode: 0o600 });

    const corruptSid = crypto.randomUUID();
    fs.writeFileSync(path.join(storeDir, `${corruptSid.toLowerCase()}.json`), '{broken-json', { mode: 0o600 });

    const symlinkSid = crypto.randomUUID();
    const decoyTarget = path.join(tmpHome, 'decoy.json');
    fs.writeFileSync(decoyTarget, '{"version":1,"proposals":[]}', { mode: 0o600 });
    fs.symlinkSync(decoyTarget, path.join(storeDir, `${symlinkSid.toLowerCase()}.json`));

    proposals._resetSubsessionProposalsForTest();
    await proposals.loadSubsessionProposals();

    await assert.rejects(
      () => proposals.listProposalsForParent(corruptSid),
      (e) => e?.status === 500 && e?.code === 'STORAGE_IO_FAILED',
    );
    await assert.rejects(
      () => proposals.listProposalsForParent(symlinkSid),
      (e) => e?.status === 500 && e?.code === 'STORAGE_IO_FAILED',
    );

    const recovered = await proposals.listProposalsForParent(recoverSid);
    assert.equal(recovered.length, 2);
    const recStarted = recovered.find((x) => x.title === '残留运行中');
    const recStarting = recovered.find((x) => x.title === '残留启动中');
    assert.equal(recStarted.status, 'started');
    assert.equal(recStarted.childRunning, false);
    assert.equal(recStarted.lastTurnStatus, 'failed');
    assert.equal(recStarted.lastTurnErrorCode, 'SUBSESSION_INTERRUPTED');
    assert.ok(recStarted.updatedAt > now, '残留 started/running 复位必须推进 updatedAt');

    assert.equal(recStarting.status, 'start_failed');
    assert.equal(recStarting.errorCode, 'SUBSESSION_INTERRUPTED');
    assert.ok(recStarting.updatedAt > now);

    const healthy = await proposals.listProposalsForParent(parentSid);
    assert.ok(healthy.length > 0, '其他正常母会话不得受损坏分片牵连');
  });

  await test('8. 单会话 20 条上限优先收口终态与 reservedFileParents 去重预占零残留', async () => {
    const capSid = crypto.randomUUID();
    seedParentSession(tmpHome, workspaceDir, capSid);
    const ids = [];
    for (let i = 1; i <= 22; i += 1) {
      const p = await proposals.createProposalFromMcp(
        { title: `配额测试 ${i}`, prompt: `正文 ${i}` },
        { parentSessionId: capSid, runId: `cap-run-${i}`, turnEpoch: i, cwd: realCwd, guiMode: 'default' },
      );
      ids.push(p.proposal_id);
      if (i <= 4) {
        await proposals.dismissProposalById(p.proposal_id, {});
      }
    }
    const afterCap = await proposals.listProposalsForParent(capSid);
    assert.ok(afterCap.length <= proposals.PER_SESSION_PROPOSAL_LIMIT, `单会话提案数应 <= 20，实际 ${afterCap.length}`);
    assert.ok(afterCap.some((x) => x.id === ids[21]), '最新待决提案应被保留');
    assert.ok(afterCap.some((x) => x.id === ids[20]), '次新待决提案应被保留');
    assert.equal(afterCap.some((x) => x.id === ids[0]), false, '最早的终态提案应被优先淘汰');
    assert.equal(afterCap.some((x) => x.id === ids[1]), false, '第二条终态提案应被优先淘汰');

    const internal = proposals._getSubsessionProposalInternalStateForTest();
    assert.equal(internal.reservedFileParents.size, 0, '创建完成后 reservedFileParents 应无泄漏残留');
  });

  await test('9. 源码与运行态安全契约：CORS 无 ACAC、WS 5s 首帧 auth 单次门禁、广播零 nonce、MCP 工具未知键兜底', async () => {
    const indexSrc = fs.readFileSync(path.join(root, 'server/index.js'), 'utf8');
    const preflightIdx = indexSrc.indexOf('/api/subsession-proposals');
    assert.ok(preflightIdx > 0, 'server/index.js 必须挂载 /api/subsession-proposals 前置 CORS 守卫');
    const preflightCodeOnly = indexSrc
      .slice(preflightIdx, preflightIdx + 1600)
      .split('\n')
      .map((l) => l.replace(/\/\/.*$/, ''))
      .join('\n');
    assert.equal(
      /Access-Control-Allow-Credentials/i.test(preflightCodeOnly),
      false,
      'Tauri /api/subsession-proposals CORS 预检代码严禁下发 Access-Control-Allow-Credentials',
    );
    assert.ok(indexSrc.includes('5000') || indexSrc.includes('5_000'), 'WS 升级须含 5s 首帧认证超时');
    assert.ok(indexSrc.includes('grantTokenMatches'), 'WS 首帧 auth 须使用定长时序安全令牌比对');

    const handlers = tools.createSubsessionProposalToolHandlers({
      propose: (args) => proposals.createProposalFromMcp(args, { parentSessionId: parentSid, runId: 't', turnEpoch: 99, cwd: realCwd }),
      dismiss: (args) => proposals.dismissProposalFromMcp(args, { parentSessionId: parentSid }),
    });
    const badRes = await handlers.propose_subsession({ title: 'x', prompt: 'y', cwd: '/etc' });
    assert.equal(badRes.isError, true);
    const parsedErr = JSON.parse(badRes.content[0].text);
    assert.equal(parsedErr.error, 'PROPOSAL_INVALID_INPUT');

    const propSrc = fs.readFileSync(path.join(root, 'server/services/subsession-proposals.js'), 'utf8');
    assert.ok(propSrc.includes('includeNonce: false'), 'WS 广播序列化必须显式 includeNonce: false');
    assert.ok(propSrc.includes("registerShutdownTask('subsession-proposals-sweep'"), '定时清理器必须接入 registerShutdownTask');
  });

  // ── 10. R1-F1: 未认证 Tauri 跨源 WS 禁入 clients 且三路广播防御性跳过 ─────────
  await test('10. R1-F1 未认证 Tauri 跨源 WS 禁窃听全站广播与延迟注册', async () => {
    const receivedPending = [];
    const receivedLocked = [];
    const receivedAuthed = [];
    const makeFakeWs = (ctx, bucket) => ({
      readyState: 1,
      __cguiCtx: ctx,
      send(msg) { bucket.push(msg); },
    });
    const wsPending = makeFakeWs({ isLocal: true, pendingTauriAuth: true, tauriAuthLockedOut: false }, receivedPending);
    const wsLocked = makeFakeWs({ isLocal: true, pendingTauriAuth: false, tauriAuthLockedOut: true }, receivedLocked);
    const wsAuthed = makeFakeWs({ isLocal: true, pendingTauriAuth: false, tauriAuthLockedOut: false, tauriAuthed: true }, receivedAuthed);

    broadcastMod.clients.add(wsPending);
    broadcastMod.clients.add(wsLocked);
    broadcastMod.clients.add(wsAuthed);
    try {
      broadcastMod.broadcast({ type: 'ping-test', secret: 'x' });
      broadcastMod.broadcastLocalOnly({ type: 'local-test', secret: 'y' });
      broadcastMod.broadcastFiltered(() => ({ type: 'filtered-test', secret: 'z' }));

      assert.equal(receivedPending.length, 0, 'pendingTauriAuth=true 连接绝不可收到任何广播');
      assert.equal(receivedLocked.length, 0, 'tauriAuthLockedOut=true 连接绝不可收到任何广播');
      assert.equal(receivedAuthed.length, 3, '已认证连接应正常收到全部 3 条广播');
    } finally {
      broadcastMod.clients.delete(wsPending);
      broadcastMod.clients.delete(wsLocked);
      broadcastMod.clients.delete(wsAuthed);
    }

    const indexSrc = fs.readFileSync(path.join(root, 'server/index.js'), 'utf8');
    assert.ok(indexSrc.includes('if (!wsCtx.pendingTauriAuth) {\n    registerAuthedWs();'), 'pendingTauriAuth 连接建连时禁止立即入 clients/registerSessionWs');
    assert.ok(indexSrc.includes('if (!wsCtx.pendingTauriAuth) {\n    sendInitialModelFrame();'), 'pendingTauriAuth 连接建连时禁止提前推送 model 帧');
  });

  // ── 11. R1-F2 & F3: 全局 jsonParser 跳过、Tauri 预检 isLocalReq、子路径兜底、WS 拒 ?wt= ──
  await test('11. R1-F2/F3 全局 25MiB 跳过、Tauri 预检 isLocalReq、子路径 404/405 收口、Tauri WS 仅认头', async () => {
    const indexSrc = fs.readFileSync(path.join(root, 'server/index.js'), 'utf8');
    const routeSrc = fs.readFileSync(path.join(root, 'server/routes/subsession-proposals.js'), 'utf8');

    // F2: 全局 jsonParser 跳过 /api/subsession-proposals
    assert.ok(
      indexSrc.includes("|| matchesApiPrefix(req, '/api/subsession-proposals')"),
      '全局 25 MiB jsonParser 必须跳过 /api/subsession-proposals',
    );
    // F3-1: 前置 Tauri CORS 预检校验 isLocalReq(req)
    const corsIdx = indexSrc.indexOf("if (!matchesApiPrefix(req, '/api/subsession-proposals')) return next();");
    assert.ok(corsIdx > 0);
    const corsBlock = indexSrc.slice(corsIdx, corsIdx + 600);
    assert.ok(corsBlock.includes('if (!isLocalReq(req)) return next();'), 'Tauri 预检必须先判 isLocalReq(req)');

    // F3-2: 路由级子路径兜底防 window-gate 放行后穿透静态 SPA fallback
    assert.ok(
      routeSrc.includes("router.use('/subsession-proposals', accessGuard({ isWrite: true })"),
      'subsession-proposals 路由必须有兜底 accessGuard + 404/405 收口',
    );

    // F3-3: 跨源 Tauri WS 仅校验 x-cgui-grant-token 请求头，绝不通过 windowCredentialOk 放行 ?wt=
    const wsTauriIdx = indexSrc.indexOf('if (isTauriHost() && isLocalReq(req) && isTauriOrigin)');
    assert.ok(wsTauriIdx > 0);
    const wsTauriEnd = indexSrc.indexOf('} else {', wsTauriIdx);
    const wsTauriCodeOnly = indexSrc
      .slice(wsTauriIdx, wsTauriEnd > wsTauriIdx ? wsTauriEnd : wsTauriIdx + 450)
      .split('\n')
      .map((l) => l.replace(/\/\/.*$/, ''))
      .join('\n');
    assert.equal(wsTauriCodeOnly.includes('windowCredentialOk'), false, '跨源 Tauri WS 代码不得调用 windowCredentialOk（禁 ?wt= / Cookie）');
    assert.ok(wsTauriCodeOnly.includes("req?.headers?.['x-cgui-grant-token']"), '跨源 Tauri WS 应仅认 x-cgui-grant-token 头');
  });

  // ── 12. R1-M4, M10 & 建议 11: 前端 Fail-Closed、Number(createdAt) 排序与 Tauri WS 先 auth ──
  await test('12. R1-M4/M10 前端 isRemoteAuthRestricted Fail-Closed、Number(createdAt) 排序与 Tauri WS 先 auth', async () => {
    const cardSrc = fs.readFileSync(path.join(root, 'client/src/components/SubsessionProposalCard.jsx'), 'utf8');
    const fnMatch = /export function isRemoteAuthRestricted\(remoteAuth\)\s*\{[\s\S]*?\n\}/.exec(cardSrc);
    assert.ok(fnMatch, '应导出 isRemoteAuthRestricted');
    // 构造同等纯函数检验全部 6 种边界态
    const fnBody = fnMatch[0].replace(/^export function isRemoteAuthRestricted\(remoteAuth\)\s*\{/, '').replace(/\}$/, '');
    const isRestricted = new Function('remoteAuth', fnBody);
    assert.equal(isRestricted(null), true, 'null 必须 Fail-Closed 返 true');
    assert.equal(isRestricted({}), true, '未解析对象必须 Fail-Closed 返 true');
    assert.equal(isRestricted({ resolved: false, isLocal: true }), true, 'resolved=false 必须 Fail-Closed 返 true');
    assert.equal(isRestricted({ resolved: true, isLocal: true }), false, '本机已解析返 false');
    assert.equal(isRestricted({ resolved: true, isLocal: false, viaTunnel: true, accessProfile: 'standard' }), true, 'standard 隧道返 true');
    assert.equal(isRestricted({ resolved: true, isLocal: false, viaTunnel: true, accessProfile: 'lan-parity' }), false, 'lan-parity 隧道返 false');
    assert.equal(isRestricted({ resolved: true, isLocal: false, viaTunnel: false }), false, '非隧道 LAN 返 false');
    assert.equal(isRestricted({ resolved: true, isLocal: false }), true, '缺 viaTunnel 字段须 Fail-Closed 返 true');

    // 建议 11: Number(createdAt) 数值排序 + M5 desktopHostRequired 精准判定
    const storeSrc = fs.readFileSync(path.join(root, 'client/src/stores/sessionStore.js'), 'utf8');
    assert.ok(
      storeSrc.includes('(Number(a?.createdAt) || 0) - (Number(b?.createdAt) || 0)'),
      'sessionStore.js 应对 Unix 毫秒整数 createdAt 使用数值排序',
    );
    assert.ok(
      storeSrc.includes("data?.desktopHostRequired === true"),
      '仅在服务端明确标示 desktopHostRequired 时才展示桌面宿主占位，不误伤 LAN',
    );

    // M10: Tauri 跨源 WS 先等原生令牌并发首帧 auth，再发 session-focus
    const wsHookSrc = fs.readFileSync(path.join(root, 'client/src/hooks/useWebSocket.js'), 'utf8');
    assert.ok(wsHookSrc.includes('!activeWsForFocus._cguiTauriAuthPending'), 'sendSessionFocus 须等待 Tauri auth 首帧发出后再发');
    assert.ok(wsHookSrc.includes("case 'subsession-proposals:token':"), 'useWebSocket 须接收独立 LAN 提案令牌帧');
  });

  // ── 13. R1-M5: 独立 proposalToken 与电脑操控 grantToken 严格隔离 ──────────────
  await test('13. R1-M5 独立 proposalToken 隔离、LAN WS 不泄 cu:grant-token 且 Tauri 域拒 proposalToken', async () => {
    const gTok = grantToken.getGrantToken();
    const pTok = grantToken.getProposalToken();
    assert.ok(typeof pTok === 'string' && /^[0-9a-f]{64}$/.test(pTok));
    assert.notEqual(gTok, pTok, 'PROPOSAL_TOKEN 必须与电脑操控 GRANT_TOKEN 独立随机生成');
    assert.equal(grantToken.grantTokenMatches(pTok), false, 'proposalToken 绝不能通过 grantTokenMatches');
    assert.equal(grantToken.proposalTokenMatches(gTok), false, 'grantToken 绝不能通过 proposalTokenMatches');
    assert.equal(grantToken.proposalTokenMatches(pTok), true);

    const indexSrc = fs.readFileSync(path.join(root, 'server/index.js'), 'utf8');
    assert.ok(indexSrc.includes("type: 'subsession-proposals:token'"), '非 Tauri 非本机非受限 WS 应下发独立 subsession-proposals:token');
    // Tauri 域绝不接受 proposalToken
    const rTauriWithPropTok = auth.evaluateSubsessionProposalAccess({
      method: 'GET',
      headers: { host: '127.0.0.1:6770', origin: 'tauri://localhost', 'x-cgui-grant-token': pTok },
      socket: { remoteAddress: '127.0.0.1' },
    }, {
      isWrite: false,
      isTauri: true,
      isAllowedHost: () => true,
      checkOrigin: () => ({ ok: true }),
      isTunnelRestricted: () => false,
      grantTokenOk: (tok) => grantToken.grantTokenMatches(tok),
    });
    assert.equal(rTauriWithPropTok.ok, false);
    assert.equal(rTauriWithPropTok.code, 'PROPOSAL_ORIGIN_DENIED');
  });

  // ── 14. R1-M6/M7/M8/M9 & 建议 12/13: 软链敏感目录、sub- 前缀、Git 树杀、.mcp.json 畸形拦截 ──
  await test('14. R1-M6/M7/M8/M9 与建议 12/13：软链敏感目录隔离、sub- 前缀信任、10s Git 树杀、畸形 .mcp.json 拦截', async () => {
    // M9: 软链指向 ~/.ssh 作为母会话 cwd -> 公网受限读取必须 Fail-Closed 返回空列表
    const sshDir = path.join(tmpHome, '.ssh');
    fs.mkdirSync(sshDir, { recursive: true, mode: 0o700 });
    const symlinkWs = path.join(tmpHome, 'innocent-link');
    fs.symlinkSync(sshDir, symlinkWs);
    const symParentSid = crypto.randomUUID();
    const symEncoded = encodeProjectDir(symlinkWs);
    const symProjDir = path.join(tmpHome, '.claude', 'projects', symEncoded);
    fs.mkdirSync(symProjDir, { recursive: true });
    fs.writeFileSync(path.join(symProjDir, `${symParentSid}.jsonl`), `${JSON.stringify({
      type: 'user',
      uuid: crypto.randomUUID(),
      sessionId: symParentSid,
      cwd: symlinkWs,
      timestamp: new Date().toISOString(),
      message: { role: 'user', content: 'symlink parent' },
    })}\n`, { mode: 0o600 });

    const createdSym = await proposals.createProposalFromMcp(
      { title: '软链敏感测试', prompt: 'secret' },
      { parentSessionId: symParentSid, runId: 'sym-1', turnEpoch: 1, cwd: symlinkWs, guiMode: 'default' },
    );
    assert.ok(createdSym.proposal_id);
    const tunnelSymList = await proposals.listProposalsForParent(symParentSid, { restricted: true });
    assert.deepEqual(tunnelSymList, [], '指向 ~/.ssh 软链目录的提案对公网受限必须返回空列表');

    // M8: workspace-trust.js 支持受管 sub- 前缀且不误删
    const wtTrustSrc = fs.readFileSync(path.join(root, 'server/services/workspace-trust.js'), 'utf8');
    assert.ok(wtTrustSrc.includes("['auto-', 'sub-']"), 'isManagedWorktreeTrustedForInternal 必须合法接受 sub- 前缀');

    // M7: launch-gate.js 支持 killTreeOnTimeout 且 subsession-proposals 显式传入 10s
    const lgSrc = fs.readFileSync(path.join(root, 'server/services/launch-gate.js'), 'utf8');
    assert.ok(lgSrc.includes('runGitSpawnWithTreeKill') && lgSrc.includes('killTreeByPidAsync'), 'launch-gate 须支持 spawn + killTreeByPidAsync');
    assert.equal(typeof launchGate.gitIn, 'function');
    const propSrc = fs.readFileSync(path.join(root, 'server/services/subsession-proposals.js'), 'utf8');
    assert.ok(propSrc.includes('timeoutMs: GIT_ROLLBACK_TIMEOUT_MS,\n          killTreeOnTimeout: true'), 'createManagedWorktree 须传 10s 硬超时与树杀');
    assert.ok(propSrc.includes('resolveClamp(latestCatalog)'), '阶段 3 必须传入 latestCatalog 重算钳制');
    assert.ok(propSrc.includes('rec.worktreeBranch || rec.pendingWorktreeBranch || null'), '极速首轮摘要须回退 pendingWorktreeBranch');
    assert.ok(propSrc.includes('worktreeBranch: finalBranch'), '步 4 合并 earlyTurnEnd 须按 finalBranch 兜底重构 handoffText');
    assert.ok(propSrc.includes('lazyPurgeExpiredRecordInLock'), '惰性过期清理须统一仅写盘成功后同步内存与删 nonce');

    // 建议 13: 项目级 .mcp.json 畸形 JSON 必须保守拦截（不得静默放行）
    const badMcpDir = path.join(tmpHome, 'bad-mcp-proj');
    fs.mkdirSync(badMcpDir, { recursive: true });
    fs.writeFileSync(path.join(badMcpDir, '.mcp.json'), '{not-valid-json', { mode: 0o600 });
    const scopes = tools.shadowingSubsessionServerScopes(badMcpDir, {
      managedPath: path.join(tmpHome, 'non-existent-managed-mcp.json'),
    });
    assert.ok(scopes.some((s) => s.includes('.mcp.json')), `畸形 .mcp.json 应保守判定遮蔽，实际: ${JSON.stringify(scopes)}`);
  });

  // ── 15. R2-重要 1: 非本机未登录与公网受限同源/无源 OPTIONS 实测返 401 / 403 LOCAL_ONLY ──
  await test('15. R2-重要 1 非本机未登录与公网受限 OPTIONS /api/subsession-proposals* 实测返 401 与 403 LOCAL_ONLY', async () => {
    const pickFreePort = async () => {
      for (let p = 6780; p <= 6798; p += 1) {
        const ok = await new Promise((resolve) => {
          const s = net.createServer();
          s.once('error', () => resolve(false));
          s.listen(p, '127.0.0.1', () => s.close(() => resolve(true)));
        });
        if (ok) return p;
      }
      throw new Error('无可用隔离测试端口');
    };
    const rawHttp = (port, method, urlPath, headers = {}, body = null) => new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      });
      req.on('error', reject);
      if (body !== null) req.write(body);
      req.end();
    });

    const srvHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r366-opt-'));
    const port = await pickFreePort();
    const tunnelHost = 'r366-opt-demo.trycloudflare.com';
    const strongPwd = 'R366!OptGate#2026';
    const env = { ...process.env };
    for (const k of Object.keys(env)) {
      if (k === 'CGUI_TAURI' || /^(ANTHROPIC_|CLAUDE_CODE_|CUA_)/.test(k)) delete env[k];
    }
    Object.assign(env, {
      HOME: srvHome,
      USERPROFILE: srvHome,
      PORT: String(port),
      HOST: '127.0.0.1',
      CGUI_DISABLE_FILE_WATCHER: '1',
      CGUI_OPEN_BROWSER: '0',
    });
    fs.mkdirSync(path.join(srvHome, '.claude-gui'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(srvHome, '.claude-gui', 'network.json'),
      JSON.stringify({ tunnelHostname: tunnelHost }, null, 2),
      { mode: 0o600 },
    );

    const child = spawn(process.execPath, [path.join(root, 'server/index.js')], {
      cwd: root,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let errBuf = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { errBuf += d.toString(); });
    try {
      const deadline = Date.now() + 20_000;
      while (!out.includes('cc-gui server READY')) {
        if (child.exitCode !== null) throw new Error(`隔离 server 提前退出 code=${child.exitCode}: ${errBuf.slice(-400)}`);
        if (Date.now() > deadline) throw new Error(`隔离 server 启动超时: ${errBuf.slice(-400)}`);
        await new Promise((r) => setTimeout(r, 50));
      }

      // 通过本机接口设置登录密码
      const setPwd = await rawHttp(
        port,
        'POST',
        '/api/tunnel/password',
        { host: `127.0.0.1:${port}`, 'content-type': 'application/json', origin: `http://127.0.0.1:${port}`, 'sec-fetch-site': 'same-origin' },
        JSON.stringify({ password: strongPwd }),
      );
      assert.equal(setPwd.status, 200, `设密应成功: ${setPwd.text}`);

      const tunnelBaseHdr = {
        host: tunnelHost,
        'cf-ray': 'r366-opt-SJC',
        'cf-connecting-ip': '203.0.113.55',
        'cf-visitor': JSON.stringify({ scheme: 'https' }),
      };

      // 1) 非本机未登录同源 OPTIONS -> 必须 401（绝不被 cors 截胡回 204）
      const unauthSameOrigin = await rawHttp(port, 'OPTIONS', `/api/subsession-proposals?parentSessionId=${parentSid}`, {
        ...tunnelBaseHdr,
        origin: `https://${tunnelHost}`,
      });
      assert.equal(unauthSameOrigin.status, 401, `非本机未登录同源 OPTIONS 必须返 401，实际 ${unauthSameOrigin.status}: ${unauthSameOrigin.text}`);

      // 2) 非本机未登录无 Origin OPTIONS -> 必须 401
      const unauthNoOrigin = await rawHttp(port, 'OPTIONS', `/api/subsession-proposals?parentSessionId=${parentSid}`, tunnelBaseHdr);
      assert.equal(unauthNoOrigin.status, 401, `非本机未登录无源 OPTIONS 必须返 401，实际 ${unauthNoOrigin.status}: ${unauthNoOrigin.text}`);

      // 3) 恶意跨源 OPTIONS -> 必须 403 PROPOSAL_ORIGIN_DENIED
      const evilOpt = await rawHttp(port, 'OPTIONS', `/api/subsession-proposals?parentSessionId=${parentSid}`, {
        ...tunnelBaseHdr,
        origin: 'https://evil.example.com',
      });
      assert.equal(evilOpt.status, 403);
      assert.equal(evilOpt.json?.code, 'PROPOSAL_ORIGIN_DENIED');

      // 4) 公网受限已登录同源 & 无源 OPTIONS -> 必须 403 LOCAL_ONLY（绝不回 204）
      const loginRes = await rawHttp(
        port,
        'POST',
        '/api/login',
        { ...tunnelBaseHdr, origin: `https://${tunnelHost}`, 'content-type': 'application/json' },
        JSON.stringify({ password: strongPwd }),
      );
      assert.equal(loginRes.status, 200, `公网登录应成功: ${loginRes.text}`);
      const setCookie = [].concat(loginRes.headers['set-cookie'] || [])[0] || '';
      const cookiePair = setCookie.split(';')[0];
      assert.ok(cookiePair.startsWith('cgui_token='), `应拿到登录 Cookie: ${setCookie}`);

      const authedSameOrigin = await rawHttp(port, 'OPTIONS', `/api/subsession-proposals?parentSessionId=${parentSid}`, {
        ...tunnelBaseHdr,
        origin: `https://${tunnelHost}`,
        cookie: cookiePair,
      });
      assert.equal(authedSameOrigin.status, 403, `公网受限同源 OPTIONS 必须返 403，实际 ${authedSameOrigin.status}: ${authedSameOrigin.text}`);
      assert.equal(authedSameOrigin.json?.code, 'LOCAL_ONLY');

      const authedNoOrigin = await rawHttp(port, 'OPTIONS', `/api/subsession-proposals?parentSessionId=${parentSid}`, {
        ...tunnelBaseHdr,
        cookie: cookiePair,
      });
      assert.equal(authedNoOrigin.status, 403, `公网受限无源 OPTIONS 必须返 403，实际 ${authedNoOrigin.status}: ${authedNoOrigin.text}`);
      assert.equal(authedNoOrigin.json?.code, 'LOCAL_ONLY');
    } finally {
      if (child.exitCode === null) {
        try { child.kill('SIGTERM'); } catch {}
        const end = Date.now() + 3000;
        while (child.exitCode === null && Date.now() < end) {
          await new Promise((r) => setTimeout(r, 50));
        }
        if (child.exitCode === null) {
          try { child.kill('SIGKILL'); } catch {}
        }
      }
      fs.rmSync(srvHome, { recursive: true, force: true });
    }
  });

  // ── 16. R2-重要 2: 504 CHAT_START_TIMEOUT 记 attempt.procId + presetSessionId 匹配 + 强杀存活子进程 ──
  await test('16. R2-重要 2 504 超时返回存活 pid 时记 attempt.procId 并彻底强杀进程树零残留', async () => {
    const t504Sid = crypto.randomUUID();
    seedParentSession(tmpHome, workspaceDir, t504Sid);
    const created = await proposals.createProposalFromMcp(
      { title: '504超时强杀测试', prompt: 'simulate 504 timeout' },
      { parentSessionId: t504Sid, runId: 'r504', turnEpoch: 1, cwd: realCwd, guiMode: 'default' },
    );
    const before = (await proposals.listProposalsForParent(t504Sid)).find((x) => x.id === created.proposal_id);
    assert.ok(before?.nonce);

    // 验证 chat.js sessionCliPids 与 procCliPid 同时支持 presetSessionId 与 procId
    const fakeProcId = 'proc-504-live';
    const liveSleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const osPid = liveSleeper.pid;
    assert.ok(Number.isSafeInteger(osPid) && osPid > 0);
    const fakeMap = new Map([[fakeProcId, { sessionId: null, presetSessionId: '00000000-0000-4000-8000-000000000504', cliPid: osPid }]]);
    assert.deepEqual(chatMod.sessionCliPids('00000000-0000-4000-8000-000000000504', fakeMap), [osPid]);
    assert.equal(chatMod.procCliPid(fakeProcId, fakeMap), osPid);

    const stoppedProcIds = [];
    try {
      await assert.rejects(
        () => proposals.startProposalById(
          before.id,
          { userConfirmed: true, nonce: before.nonce, expectedUpdatedAt: before.updatedAt },
          {
            startTurnFn: async () => ({ status: 504, body: { ok: false, code: 'CHAT_START_TIMEOUT', pid: fakeProcId } }),
            stopTurnFn: (pid) => { stoppedProcIds.push(pid); return true; },
            closePersistentFn: async () => ({ timedOut: false }),
            sessionCliPidsFn: () => [],
            procCliPidFn: (pid) => (pid === fakeProcId ? osPid : null),
            killTreeFn: processTreeMod.killTreeByPidAsync,
          },
        ),
        (e) => e?.status === 500 && e?.code === 'SUBSESSION_START_FAILED',
      );
      assert.deepEqual(stoppedProcIds, [fakeProcId], '504 返回存活 pid 后回滚必须携带 attempt.procId 调用 stopInternalTurn');

      // 验证真实 OS 子进程已被 killTreeByPidAsync 彻底清理无残留
      let alive = true;
      const deadBy = Date.now() + 3000;
      while (Date.now() < deadBy) {
        try {
          process.kill(osPid, 0);
          await new Promise((r) => setTimeout(r, 40));
        } catch {
          alive = false;
          break;
        }
      }
      assert.equal(alive, false, `存活子进程 pid=${osPid} 必须已被回滚彻底强杀`);

      const after = (await proposals.listProposalsForParent(t504Sid)).find((x) => x.id === before.id);
      assert.equal(after.status, 'start_failed');
      assert.ok(after.nonce && after.nonce !== before.nonce, '回滚至 start_failed 须轮换新 nonce');
    } finally {
      try { process.kill(osPid, 'SIGKILL'); } catch {}
    }
  });

  // ── 17. R2-重要 3: 真实 linked_worktree evaluateCanUseWorktree===true 与异常软链 .git 零 git 派生 403 ──
  await test('17. R2-重要 3 真实 linked_worktree 放行 canUseWorktree 且异常软链 .git 零 git 派生返 403 WORKSPACE_NOT_TRUSTED', async () => {
    const mainRepo = path.join(tmpHome, 'r366-main-repo');
    fs.mkdirSync(mainRepo, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: mainRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: mainRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: mainRepo, stdio: 'ignore' });
    fs.writeFileSync(path.join(mainRepo, 'README.md'), 'hello\n');
    execFileSync('git', ['add', 'README.md'], { cwd: mainRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: mainRepo, stdio: 'ignore' });

    const realMainRepo = fs.realpathSync(mainRepo);
    const mainTrustInfo = await trust.trustOf(realMainRepo, { fresh: true });
    await trust.trustWorkspace(realMainRepo, mainTrustInfo.root);

    const wtContainer = path.join(path.dirname(realMainRepo), `${path.basename(realMainRepo)}-worktrees`);
    fs.mkdirSync(wtContainer, { recursive: true });
    const linkedWt = path.join(wtContainer, 'wt-linked-r366');
    execFileSync('git', ['worktree', 'add', '-b', 'gui/wt-linked-r366', linkedWt, 'HEAD'], { cwd: realMainRepo, stdio: 'ignore' });
    const realLinkedWt = fs.realpathSync(linkedWt);
    const wtTrustInfo = await trust.trustOf(realLinkedWt, { fresh: true });
    await trust.trustWorkspace(realLinkedWt, wtTrustInfo.root);

    // 真实 linked_worktree：修正 pre.candidateRoot 后必须返 true
    assert.equal(
      await proposals.evaluateCanUseWorktree(realLinkedWt),
      true,
      '已信任主仓的真实 linked_worktree 必须判定 canUseWorktree === true',
    );

    // 异常软链 .git：前置纯 FS resolveWorktreeTrustPrecheck 必须在任何 git 派生前即拦截为 403 WORKSPACE_NOT_TRUSTED
    const badGitWs = path.join(tmpHome, 'r366-symlink-dotgit');
    const decoyDir = path.join(tmpHome, 'decoy-git-dir');
    fs.mkdirSync(badGitWs, { recursive: true });
    fs.mkdirSync(decoyDir, { recursive: true });
    const realBadGitWs = fs.realpathSync(badGitWs);
    const badTrustInfo = await trust.trustOf(realBadGitWs, { fresh: true });
    await trust.trustWorkspace(realBadGitWs, badTrustInfo.root);
    fs.symlinkSync(decoyDir, path.join(realBadGitWs, '.git'));

    assert.equal(await proposals.evaluateCanUseWorktree(realBadGitWs), false, '软链 .git 的 canUseWorktree 必须为 false');

    const badSid = crypto.randomUUID();
    seedParentSession(tmpHome, realBadGitWs, badSid);
    const badProp = await proposals.createProposalFromMcp(
      { title: '软链点git启动测试', prompt: 'must block', use_worktree: true },
      { parentSessionId: badSid, runId: 'badgit', turnEpoch: 1, cwd: realBadGitWs, guiMode: 'default' },
    );
    const listed = (await proposals.listProposalsForParent(badSid)).find((x) => x.id === badProp.proposal_id);
    await assert.rejects(
      () => proposals.startProposalById(listed.id, { userConfirmed: true, nonce: listed.nonce, expectedUpdatedAt: listed.updatedAt }),
      (e) => e?.status === 403 && e?.code === 'WORKSPACE_NOT_TRUSTED',
    );
    // 校验前置失败保原态与原 nonce
    assert.equal(proposals.verifyProposalNonce(listed.id, listed.nonce), true, '前置 403 失败必须保留原 nonce');
  });

  // ── 18. R2-重要 4 & 建议 2/3: 全机满 300 条且仅本会话含 <20 条可回收终态可正常回收创建 ──
  await test('18. R2-重要 4/建议 2/3 全机满 300 条仅本会话有 <20 条终态可成功回收 + WS oversize 锁死 + 空 cwd Fail-Closed', async () => {
    const capDir = path.join(tmpHome, '.claude-gui', 'subsession-proposals');
    // 清空前置用例留下的分片以精确构造 300 条满额态（仍在同一 tmpHome 保证 session-reader 一致）
    fs.rmSync(capDir, { recursive: true, force: true });
    fs.mkdirSync(capDir, { recursive: true, mode: 0o700 });
    proposals._resetSubsessionProposalsForTest();

    const selfSid = crypto.randomUUID();
    const { realCwd: capCwd, encoded: capHash } = seedParentSession(tmpHome, workspaceDir, selfSid);
    const now = Date.now();
    const makeRec = (ownerSid, idx, status = 'proposed') => ({
      id: `prop_${ownerSid.replace(/-/g, '').slice(0, 8)}_${String(idx).padStart(3, '0')}`,
      parentSessionId: ownerSid.toLowerCase(),
      title: `t-${idx}`,
      summary: '',
      prompt: 'p',
      promptTruncated: false,
      context: 'fresh',
      useWorktree: false,
      model: null,
      effort: null,
      permissionMode: null,
      edited: false,
      status,
      childSessionId: null,
      childProjectHash: null,
      childDeleted: false,
      lastTurnStatus: null,
      lastTurnErrorCode: null,
      firstTurnSettled: false,
      worktreeBranch: null,
      completionSummary: null,
      completionSummaryTruncated: false,
      handoffText: null,
      errorCode: null,
      createdAt: now - 10_000 + idx,
      updatedAt: now - 10_000 + idx,
      expiresAt: now + proposals.PROPOSAL_TTL_MS,
      parentDeleted: false,
    });

    // 1) 建议 3: parentCwd 缺失的分片对公网受限必须 Fail-Closed 返回空列表
    const nullCwdSid = crypto.randomUUID();
    fs.writeFileSync(path.join(capDir, `${nullCwdSid.toLowerCase()}.json`), JSON.stringify({
      version: 1,
      parentSessionId: nullCwdSid.toLowerCase(),
      parentProjectHash: capHash,
      parentCwd: null,
      proposals: [makeRec(nullCwdSid, 0, 'proposed')],
    }), { mode: 0o600 });
    await proposals.loadSubsessionProposals();
    assert.deepEqual(
      await proposals.listProposalsForParent(nullCwdSid, { restricted: true }),
      [],
      'parentCwd 缺失的分片对公网受限必须 Fail-Closed 返回空列表',
    );
    fs.unlinkSync(path.join(capDir, `${nullCwdSid.toLowerCase()}.json`));
    proposals._resetSubsessionProposalsForTest();

    // 2) 15 个他会话各 19 条不可回收 proposed = 285 条
    for (let s = 0; s < 15; s += 1) {
      const otherSid = crypto.randomUUID();
      const recs = Array.from({ length: 19 }, (_, i) => makeRec(otherSid, i, 'proposed'));
      fs.writeFileSync(path.join(capDir, `${otherSid.toLowerCase()}.json`), JSON.stringify({
        version: 1,
        parentSessionId: otherSid.toLowerCase(),
        parentProjectHash: capHash,
        parentCwd: capCwd,
        proposals: recs,
      }), { mode: 0o600 });
    }
    // 本会话 selfSid 含 14 条 proposed + 1 条可回收 dismissed = 15 条（< 20 条，全机恰好 300 条）
    const selfRecs = [
      makeRec(selfSid, 0, 'dismissed'),
      ...Array.from({ length: 14 }, (_, i) => makeRec(selfSid, i + 1, 'proposed')),
    ];
    fs.writeFileSync(path.join(capDir, `${selfSid.toLowerCase()}.json`), JSON.stringify({
      version: 1,
      parentSessionId: selfSid.toLowerCase(),
      parentProjectHash: capHash,
      parentCwd: capCwd,
      proposals: selfRecs,
    }), { mode: 0o600 });
    await proposals.loadSubsessionProposals();

    // 此时全机恰好 300 条且唯一可回收项在本会话内（< 20 条）：新创建必须成功回收本会话 dismissed 而不误报 PROPOSAL_LIMIT_REACHED
    const created = await proposals.createProposalFromMcp(
      { title: '300上限回收本会话终态', prompt: 'evict own dismissed' },
      { parentSessionId: selfSid, runId: 'cap300-run', turnEpoch: 1, cwd: capCwd, guiMode: 'default' },
    );
    assert.ok(created.proposal_id, '全机满 300 条且本会话有 <20 条可回收终态时必须成功创建');
    const selfAfter = await proposals.listProposalsForParent(selfSid);
    assert.equal(selfAfter.length, 15);
    assert.equal(selfAfter.some((x) => x.id === selfRecs[0].id), false, '本会话 dismissed 终态应被回收');
    assert.equal(selfAfter.some((x) => x.id === created.proposal_id), true, '新提案应落盘存在');

    // 3) 建议 2 源码断言：未认证 Tauri WS 超长帧立即关闭锁死 & 前端心跳/可见性 ping 避让 _cguiTauriAuthPending
    const indexSrc = fs.readFileSync(path.join(root, 'server/index.js'), 'utf8');
    assert.ok(indexSrc.includes("ws.close(4003, 'auth_oversize')"), '未认证 Tauri WS 收到超长帧必须 4003 auth_oversize 锁死关闭');
    const wsHookSrc = fs.readFileSync(path.join(root, 'client/src/hooks/useWebSocket.js'), 'utf8');
    const pendingPingGuards = wsHookSrc.match(/if \(ws\._cguiTauriAuthPending\) return;/g) || [];
    assert.ok(pendingPingGuards.length >= 2, '心跳与 visibilitychange 的 ping 均须在 _cguiTauriAuthPending 期间跳过');
  });

  // ── 19. R3-重要 1: 伪造普通文件 .git (non_worktree_git) / 未直信 main_repo / not_git 零 git 派生拦截 ──
  await test('19. R3-重要 1 伪造普通文件 .git、未直信 main_repo 与 not_git 全形态零 git 派生收口', async () => {
    const wtOpsMod = await import('../../server/services/worktree-ops.js');
    const capDir = path.join(tmpHome, '.claude-gui', 'subsession-proposals');
    fs.rmSync(capDir, { recursive: true, force: true });
    fs.mkdirSync(capDir, { recursive: true, mode: 0o700 });
    proposals._resetSubsessionProposalsForTest();
    await proposals.loadSubsessionProposals();

    // (a) 未直信目录伪造普通文件 .git 指向已信任真实主仓（non_worktree_git + trusted: false）
    const trustedMain = path.join(tmpHome, 'r366-trusted-main-target');
    fs.mkdirSync(trustedMain, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: trustedMain, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: trustedMain, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: trustedMain, stdio: 'ignore' });
    fs.writeFileSync(path.join(trustedMain, 'README.md'), 'init\n');
    execFileSync('git', ['add', 'README.md'], { cwd: trustedMain, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: trustedMain, stdio: 'ignore' });
    const realTrustedMain = fs.realpathSync(trustedMain);
    const trustedMainInfo = await trust.trustOf(realTrustedMain, { fresh: true });
    await trust.trustWorkspace(realTrustedMain, trustedMainInfo.root);

    const fakeDotGitDir = path.join(tmpHome, 'r366-fake-dotgit-file');
    fs.mkdirSync(fakeDotGitDir, { recursive: true });
    const realFakeDir = fs.realpathSync(fakeDotGitDir);
    fs.writeFileSync(path.join(realFakeDir, '.git'), `gitdir: ${path.join(realTrustedMain, '.git')}\n`, { mode: 0o600 });

    const preFake = await wtOpsMod.resolveWorktreeTrustPrecheck(realFakeDir);
    assert.equal(preFake.kind, 'non_worktree_git', '伪造普通文件 .git 必须识别为 non_worktree_git');
    assert.equal(preFake.trusted, false, '未直信目录的 non_worktree_git 必须 trusted === false');
    assert.equal(await proposals.evaluateCanUseWorktree(realFakeDir), false, '伪造普通文件 .git 的 canUseWorktree 必须为 false');
    const fakeSid = crypto.randomUUID();
    seedParentSession(tmpHome, realFakeDir, fakeSid);
    const fakeProp = await proposals.createProposalFromMcp(
      { title: '伪造dotgit文件', prompt: 'block non_worktree_git', use_worktree: true },
      { parentSessionId: fakeSid, runId: 'fakegit-1', turnEpoch: 1, cwd: realFakeDir, guiMode: 'default' },
    );
    const fakeItem = (await proposals.listProposalsForParent(fakeSid)).find((x) => x.id === fakeProp.proposal_id);
    await assert.rejects(
      () => proposals.startProposalById(fakeItem.id, { userConfirmed: true, nonce: fakeItem.nonce, expectedUpdatedAt: fakeItem.updatedAt }),
      (e) => e?.status === 403 && e?.code === 'WORKSPACE_NOT_TRUSTED',
    );
    assert.equal(proposals.verifyProposalNonce(fakeItem.id, fakeItem.nonce), true, '拦截后必须保留原 nonce');

    // (b) 未信任父级 Git 仓内的已信任子目录（main_repo 命中但主仓根未信任 -> trusted: false）
    const untrustedRepo = path.join(tmpHome, 'r366-untrusted-parent-repo');
    const trustedSub = path.join(untrustedRepo, 'trusted-subdir');
    fs.mkdirSync(trustedSub, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: untrustedRepo, stdio: 'ignore' });
    const realSub = fs.realpathSync(trustedSub);
    // 仅信任子目录而不信任父主仓（直接向 ~/.claude.json 写子目录条目，确保父仓库根本身未信任）
    const claudeJsonPath = path.join(tmpHome, '.claude.json');
    const cj = fs.existsSync(claudeJsonPath) ? JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8')) : {};
    cj.projects = cj.projects || {};
    cj.projects[realSub] = { hasTrustDialogAccepted: true };
    delete cj.projects[fs.realpathSync(untrustedRepo)];
    fs.writeFileSync(claudeJsonPath, JSON.stringify(cj, null, 2), { mode: 0o600 });
    await trust.trustOf(realSub, { fresh: true });
    await trust.trustOf(fs.realpathSync(untrustedRepo), { fresh: true });

    const preMainUntrusted = await wtOpsMod.resolveWorktreeTrustPrecheck(realSub);
    assert.equal(preMainUntrusted.kind, 'main_repo');
    assert.equal(preMainUntrusted.trusted, false);
    assert.equal(await proposals.evaluateCanUseWorktree(realSub), false, '父级 main_repo 未信任时 canUseWorktree 必须为 false');
    const subSid = crypto.randomUUID();
    seedParentSession(tmpHome, realSub, subSid);
    const subProp = await proposals.createProposalFromMcp(
      { title: '未直信主仓子目录', prompt: 'block untrusted main_repo', use_worktree: true },
      { parentSessionId: subSid, runId: 'untrust-main', turnEpoch: 1, cwd: realSub, guiMode: 'default' },
    );
    const subItem = (await proposals.listProposalsForParent(subSid)).find((x) => x.id === subProp.proposal_id);
    await assert.rejects(
      () => proposals.startProposalById(subItem.id, { userConfirmed: true, nonce: subItem.nonce, expectedUpdatedAt: subItem.updatedAt }),
      (e) => e?.status === 403 && e?.code === 'WORKSPACE_NOT_TRUSTED',
    );

    // (c) 纯非 Git 已信任目录（not_git -> 零 git 派生直接返 400 NOT_GIT_REPO）
    const plainDir = path.join(tmpHome, 'r366-plain-nogit-dir');
    fs.mkdirSync(plainDir, { recursive: true });
    const realPlain = fs.realpathSync(plainDir);
    const plainTrust = await trust.trustOf(realPlain, { fresh: true });
    await trust.trustWorkspace(realPlain, plainTrust.root);
    const prePlain = await wtOpsMod.resolveWorktreeTrustPrecheck(realPlain);
    assert.equal(prePlain.kind, 'not_git');
    assert.equal(await proposals.evaluateCanUseWorktree(realPlain), false, 'not_git 的 canUseWorktree 必须为 false');
    const plainSid = crypto.randomUUID();
    seedParentSession(tmpHome, realPlain, plainSid);
    const plainProp = await proposals.createProposalFromMcp(
      { title: '非Git目录', prompt: 'block not_git', use_worktree: true },
      { parentSessionId: plainSid, runId: 'nogit-1', turnEpoch: 1, cwd: realPlain, guiMode: 'default' },
    );
    const plainItem = (await proposals.listProposalsForParent(plainSid)).find((x) => x.id === plainProp.proposal_id);
    await assert.rejects(
      () => proposals.startProposalById(plainItem.id, { userConfirmed: true, nonce: plainItem.nonce, expectedUpdatedAt: plainItem.updatedAt }),
      (e) => e?.status === 400 && e?.code === 'NOT_GIT_REPO',
    );

    // (d) 静态序守卫：evaluateCanUseWorktree 与 startProposalById 两处均在 findGitRoot 之前完成 not_git 与 wtPre.trusted !== true 收口
    const propSrc = fs.readFileSync(path.join(root, 'server/services/subsession-proposals.js'), 'utf8');
    const evalIdx = propSrc.indexOf('export async function evaluateCanUseWorktree(');
    const evalFindIdx = propSrc.indexOf('await findGitRoot(parentCwd)', evalIdx);
    const evalSlice = propSrc.slice(evalIdx, evalFindIdx);
    assert.ok(evalSlice.includes("if (pre.kind === 'not_git') return false;"));
    assert.ok(evalSlice.includes('if (pre.trusted !== true || !pre.candidateRoot) return false;'));

    const startWtIdx = propSrc.indexOf('const wtPre = await resolveWorktreeTrustPrecheck(parentCwd)');
    const startFindIdx = propSrc.indexOf('await findGitRoot(parentCwd)', startWtIdx);
    const startSlice = propSrc.slice(startWtIdx, startFindIdx);
    assert.ok(startSlice.includes("if (wtPre.kind === 'not_git')"));
    assert.ok(startSlice.includes('if (wtPre.trusted !== true || !wtPre.candidateRoot)'));
  });

  // ── 20. R3-重要 2: detached 进程组、escalateMs 参数名修正与 listWorktrees 透传 killTreeOnTimeout ──
  await test('20. R3-重要 2 runGitSpawnWithTreeKill detached、escalateMs 修正与 listWorktrees 透传 killTreeOnTimeout', async () => {
    const lgSrc = fs.readFileSync(path.join(root, 'server/services/launch-gate.js'), 'utf8');
    assert.ok(
      lgSrc.includes("detached: process.platform !== 'win32'"),
      'runGitSpawnWithTreeKill 必须在非 Windows 下设置 detached: true 使子进程成为独立进程组首',
    );
    assert.ok(
      lgSrc.includes('killTreeByPidAsync(child.pid, { escalateMs: 3000 })'),
      'runGitSpawnWithTreeKill 须传 escalateMs 而非无效的 timeoutMs',
    );
    assert.equal(lgSrc.includes('killTreeByPidAsync(child.pid, { timeoutMs'), false);

    const propSrc = fs.readFileSync(path.join(root, 'server/services/subsession-proposals.js'), 'utf8');
    assert.ok(
      propSrc.includes('killTreeFn(osPid, { escalateMs: 2000 })'),
      'rollbackStartingExternalResources 须传 escalateMs 而非无效的 timeoutMs',
    );
    assert.equal(propSrc.includes('killTreeFn(osPid, { timeoutMs'), false);

    const wtOpsSrc = fs.readFileSync(path.join(root, 'server/services/worktree-ops.js'), 'utf8');
    assert.ok(
      wtOpsSrc.includes('export async function listWorktrees(root, { signal, timeoutMs = 10_000, platform = process.platform, killTreeOnTimeout = false } = {})'),
      'listWorktrees 须支持接收 killTreeOnTimeout',
    );
    assert.ok(
      wtOpsSrc.includes("gitIn(root, ['worktree', 'list', '--porcelain'], { timeout: timeoutMs, signal, killTreeOnTimeout })"),
      'listWorktrees 须向 gitIn 透传 killTreeOnTimeout',
    );
    assert.ok(
      wtOpsSrc.includes('listWorktrees(root, { signal, timeoutMs: Math.min(timeoutMs, 10_000), killTreeOnTimeout })'),
      'removeManagedWorktree 调 listWorktrees 须透传 killTreeOnTimeout',
    );
  });

  // ── 21. R3-重要 3 & 建议 1: 异常混合快照先判 viaTunnel + Tauri 前置 CORS 拒绝含 .. 路径 ──
  await test('21. R3-重要 3/建议 1 异常混合快照 Fail-Closed 与 Tauri 前置 CORS 拒绝含 .. 路径', async () => {
    const cardSrc = fs.readFileSync(path.join(root, 'client/src/components/SubsessionProposalCard.jsx'), 'utf8');
    const fnMatch = /export function isRemoteAuthRestricted\(remoteAuth\)\s*\{[\s\S]*?\n\}/.exec(cardSrc);
    assert.ok(fnMatch);
    const fnBody = fnMatch[0].replace(/^export function isRemoteAuthRestricted\(remoteAuth\)\s*\{/, '').replace(/\}$/, '');
    const isRestricted = new Function('remoteAuth', fnBody);

    // R3-重要 3: isLocal=true 与 viaTunnel=true 异常混合快照必须先判 viaTunnel -> standard 返 true
    assert.equal(
      isRestricted({ resolved: true, isLocal: true, viaTunnel: true, accessProfile: 'standard' }),
      true,
      '异常混合快照 { isLocal: true, viaTunnel: true, accessProfile: standard } 必须 Fail-Closed 返 true',
    );
    assert.equal(
      isRestricted({ resolved: true, isLocal: true, viaTunnel: true, accessProfile: 'lan-parity' }),
      false,
    );

    // R3-建议 1: 隔离 Tauri 后端实测含 .. 路径的 OPTIONS 不得获发 ACAO 且必须返 403 PROPOSAL_ORIGIN_DENIED
    const pickFreePort = async () => {
      for (let p = 6780; p <= 6798; p += 1) {
        const ok = await new Promise((resolve) => {
          const s = net.createServer();
          s.once('error', () => resolve(false));
          s.listen(p, '127.0.0.1', () => s.close(() => resolve(true)));
        });
        if (ok) return p;
      }
      throw new Error('无可用隔离测试端口');
    };
    const rawHttp = (port, method, urlPath, headers = {}) => new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      });
      req.on('error', reject);
      req.end();
    });

    const tauriHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r366-tauri-dotdot-'));
    const port = await pickFreePort();
    const preloadHref = pathToFileURL(path.join(root, 'tests/unit/q8-helpers/cu-preload.mjs')).href;
    const env = { ...process.env };
    for (const k of Object.keys(env)) {
      if (k === 'CGUI_TAURI' || k === 'CU_TEST_HOME' || /^(ANTHROPIC_|CLAUDE_CODE_|CUA_)/.test(k)) delete env[k];
    }
    Object.assign(env, {
      HOME: tauriHome,
      USERPROFILE: tauriHome,
      CU_TEST_HOME: tauriHome,
      CGUI_TAURI: '1',
      PORT: String(port),
      HOST: '127.0.0.1',
      CGUI_DISABLE_FILE_WATCHER: '1',
      CGUI_OPEN_BROWSER: '0',
    });
    const child = spawn(process.execPath, ['--import', preloadHref, path.join(root, 'server/index.js')], {
      cwd: root,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let errBuf = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { errBuf += d.toString(); });
    try {
      const deadline = Date.now() + 20_000;
      while (!out.includes('cc-gui server READY')) {
        if (child.exitCode !== null) throw new Error(`隔离 Tauri 后端提前退出 code=${child.exitCode}: ${errBuf.slice(-400)}`);
        if (Date.now() > deadline) throw new Error(`隔离 Tauri 后端启动超时: ${errBuf.slice(-400)}`);
        await new Promise((r) => setTimeout(r, 50));
      }

      // 合法路径仍返 204 + ACAO 且无 ACAC
      const okOpt = await rawHttp(port, 'OPTIONS', '/api/subsession-proposals', {
        host: `127.0.0.1:${port}`,
        origin: 'tauri://localhost',
      });
      assert.equal(okOpt.status, 204);
      assert.equal(okOpt.headers['access-control-allow-origin'], 'tauri://localhost');
      assert.equal(okOpt.headers['access-control-allow-credentials'], undefined);

      // 含 .. 穿越路径必须拒返 403 且绝不下发 ACAO
      for (const badPath of [
        '/api/subsession-proposals/../health',
        '/api/subsession-proposals/%2e%2e/health',
      ]) {
        const badOpt = await rawHttp(port, 'OPTIONS', badPath, {
          host: `127.0.0.1:${port}`,
          origin: 'tauri://localhost',
        });
        assert.equal(badOpt.status, 403, `含 .. 路径 ${badPath} 须返 403，实际 ${badOpt.status}: ${badOpt.text}`);
        assert.equal(badOpt.headers['access-control-allow-origin'], undefined, `含 .. 路径 ${badPath} 严禁下发 ACAO`);
      }
    } finally {
      if (child.exitCode === null) {
        try { child.kill('SIGTERM'); } catch {}
        const end = Date.now() + 3000;
        while (child.exitCode === null && Date.now() < end) {
          await new Promise((r) => setTimeout(r, 50));
        }
        if (child.exitCode === null) {
          try { child.kill('SIGKILL'); } catch {}
        }
      }
      fs.rmSync(tauriHome, { recursive: true, force: true });
    }
  });

  // ── 22. R3-建议 2: withGlobalCapQueue phase2 循环同步复检与并发满额不超 300/50 ──
  await test('22. R3-建议 2 withGlobalCapQueue 阶段 2 循环同步复检保证并发不超 300 条 / 50 分片上限', async () => {
    const capDir = path.join(tmpHome, '.claude-gui', 'subsession-proposals');
    fs.rmSync(capDir, { recursive: true, force: true });
    fs.mkdirSync(capDir, { recursive: true, mode: 0o700 });
    proposals._resetSubsessionProposalsForTest();

    const now = Date.now();
    const makeRec = (ownerSid, idx, status = 'proposed') => ({
      id: `prop_${ownerSid.replace(/-/g, '').slice(0, 8)}_${String(idx).padStart(3, '0')}`,
      parentSessionId: ownerSid.toLowerCase(),
      title: `c-${idx}`,
      summary: '',
      prompt: 'p',
      promptTruncated: false,
      context: 'fresh',
      useWorktree: false,
      model: null,
      effort: null,
      permissionMode: null,
      edited: false,
      status,
      childSessionId: null,
      childProjectHash: null,
      childDeleted: false,
      lastTurnStatus: null,
      lastTurnErrorCode: null,
      firstTurnSettled: false,
      worktreeBranch: null,
      completionSummary: null,
      completionSummaryTruncated: false,
      handoffText: null,
      errorCode: null,
      createdAt: now - 20_000 + idx,
      updatedAt: now - 20_000 + idx,
      expiresAt: now + proposals.PROPOSAL_TTL_MS,
      parentDeleted: false,
    });

    // 铺满 50 个分片（49 个普通会话 + 1 个全 dismissed 冷分片，共 299 条 + 1 条可回收 = 300 条）
    const encHash = encodeProjectDir(realCwd);
    for (let s = 0; s < 49; s += 1) {
      const sid = crypto.randomUUID();
      // 49 个分片共 296 条：前 2 个含 1 条 dismissed，其余均为不可回收 proposed
      const count = s < 2 ? 7 : 6; // 2*7 + 47*6 = 14 + 282 = 296
      const recs = Array.from({ length: count }, (_, i) => makeRec(sid, i, (s < 2 && i === 0) ? 'dismissed' : 'proposed'));
      fs.writeFileSync(path.join(capDir, `${sid.toLowerCase()}.json`), JSON.stringify({
        version: 1,
        parentSessionId: sid.toLowerCase(),
        parentProjectHash: encHash,
        parentCwd: realCwd,
        proposals: recs,
      }), { mode: 0o600 });
    }
    const coldSid = crypto.randomUUID();
    fs.writeFileSync(path.join(capDir, `${coldSid.toLowerCase()}.json`), JSON.stringify({
      version: 1,
      parentSessionId: coldSid.toLowerCase(),
      parentProjectHash: encHash,
      parentCwd: realCwd,
      proposals: Array.from({ length: 4 }, (_, i) => makeRec(coldSid, i, 'dismissed')),
    }), { mode: 0o600 }); // 296 + 4 = 300 条，共 50 分片
    await proposals.loadSubsessionProposals();

    // 并发由 2 个全新母会话同时抢占创建多条提案，校验绝不突破 300 条与 50 分片上限且预占零泄漏
    const newSidA = crypto.randomUUID();
    const newSidB = crypto.randomUUID();
    seedParentSession(tmpHome, workspaceDir, newSidA);
    seedParentSession(tmpHome, workspaceDir, newSidB);
    const settled = await Promise.allSettled([
      proposals.createProposalFromMcp({ title: '并发A1', prompt: 'a1' }, { parentSessionId: newSidA, runId: 'rA', turnEpoch: 1, cwd: realCwd, guiMode: 'default' }),
      proposals.createProposalFromMcp({ title: '并发A2', prompt: 'a2' }, { parentSessionId: newSidA, runId: 'rA', turnEpoch: 2, cwd: realCwd, guiMode: 'default' }),
      proposals.createProposalFromMcp({ title: '并发B1', prompt: 'b1' }, { parentSessionId: newSidB, runId: 'rB', turnEpoch: 1, cwd: realCwd, guiMode: 'default' }),
      proposals.createProposalFromMcp({ title: '并发B2', prompt: 'b2' }, { parentSessionId: newSidB, runId: 'rB', turnEpoch: 2, cwd: realCwd, guiMode: 'default' }),
    ]);
    assert.ok(settled.some((r) => r.status === 'fulfilled'), '应至少有并发提案回收冷分片后成功创建');
    const stNow = proposals._getSubsessionProposalInternalStateForTest();
    let totalProps = 0;
    for (const m of stNow.shardMap.values()) totalProps += m.count;
    assert.ok(totalProps <= proposals.GLOBAL_PROPOSAL_LIMIT, `并发创建后总条数须 <= 300，实际 ${totalProps}`);
    assert.ok(stNow.shardMap.size <= proposals.GLOBAL_SHARD_LIMIT, `并发创建后总分片数须 <= 50，实际 ${stNow.shardMap.size}`);
    assert.equal(stNow.reservedProposals, 0, '并发结束后 reservedProposals 必须归零');
    assert.equal(stNow.reservedFileParents.size, 0, '并发结束后 reservedFileParents 必须归零');

    const propSrc = fs.readFileSync(path.join(root, 'server/services/subsession-proposals.js'), 'utf8');
    assert.ok(propSrc.includes('while (!isGlobalCapSatisfiedNow() && rounds < 4)'), 'phase2 必须在 withGlobalCapQueue 内循环同步复检上限');
  });

  // ── 23. R4-重要 1: WAL 步 3 / 步 4 锁内 I/O 异常均汇入 failToRollback（杀进程树/撤信任/删树/清槽/隔离） ──
  await test('23. R4-重要 1 WAL 步 3（registerSideBranch 异常）与步 4（提交写盘异常）完整触发回滚、杀子进程树、撤受管信任与隔离分片', async () => {
    const wtOpsMod = await import('../../server/services/worktree-ops.js');
    const sbMod = await import('../../server/services/side-branches.js');
    const capDir = path.join(tmpHome, '.claude-gui', 'subsession-proposals');
    fs.rmSync(capDir, { recursive: true, force: true });
    fs.mkdirSync(capDir, { recursive: true, mode: 0o700 });
    proposals._resetSubsessionProposalsForTest();
    await proposals.loadSubsessionProposals();

    // 构造真实已信任带初始提交的 Git 仓库
    const wtRepo = path.join(tmpHome, 'r366-r4-rollback-repo');
    fs.mkdirSync(wtRepo, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: wtRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: wtRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: wtRepo, stdio: 'ignore' });
    fs.writeFileSync(path.join(wtRepo, 'README.md'), 'r4 rollback test\n');
    execFileSync('git', ['add', 'README.md'], { cwd: wtRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: wtRepo, stdio: 'ignore' });
    const realRepo = fs.realpathSync(wtRepo);
    const repoTrustInfo = await trust.trustOf(realRepo, { fresh: true });
    await trust.trustWorkspace(realRepo, repoTrustInfo.root);
    const wtContainer = wtOpsMod.worktreeContainerFor(realRepo);

    // (a) 步 3 registerSideBranch 抛 I/O 错误 -> 必须进入 failToRollback 撤销受管信任、删除 Worktree/分支并释放并发槽
    const sidStep3 = crypto.randomUUID();
    seedParentSession(tmpHome, realRepo, sidStep3);
    const prop3 = await proposals.createProposalFromMcp(
      { title: 'R4步3异常回滚', prompt: 'rollback on step3 registerSideBranch error', use_worktree: true },
      { parentSessionId: sidStep3, runId: 'r4-s3', turnEpoch: 1, cwd: realRepo, guiMode: 'default' },
    );
    const item3 = (await proposals.listProposalsForParent(sidStep3)).find((x) => x.id === prop3.proposal_id);

    let wtPath3 = null;
    let trustedBeforeStep3Fail = false;
    await assert.rejects(
      () => proposals.startProposalById(
        item3.id,
        { userConfirmed: true, nonce: item3.nonce, expectedUpdatedAt: item3.updatedAt },
        {
          registerSideBranchFn: async (entry) => {
            wtPath3 = path.join(wtContainer, `sub-${String(entry.sessionId).slice(0, 12)}`);
            assert.equal(fs.existsSync(wtPath3), true, '步 3 抛错前 Worktree 目录应已创建');
            const trustBefore = await trust.isManagedWorktreeTrustedForInternal({ mainCwd: realRepo, wtPath: wtPath3 });
            trustedBeforeStep3Fail = trustBefore.trusted === true && trust.isTrustedSync(wtPath3) === true;
            throw Object.assign(new Error('simulated EIO on registerSideBranch'), { code: 'STORAGE_IO_FAILED', status: 500 });
          },
        },
      ),
      (e) => e?.status === 500 && e?.code === 'STORAGE_IO_FAILED',
    );
    assert.equal(trustedBeforeStep3Fail, true, '步 3 抛错前受管 Worktree 应处于已登记内部信任态');
    assert.ok(wtPath3 && !fs.existsSync(wtPath3), '步 3 异常回滚后新建 Worktree 目录必须已删除');
    // 即使重新出现同路径目录，内存受管信任表也必须已由 revokeTrustedManagedWorktree 撤销
    fs.mkdirSync(wtPath3, { recursive: true });
    try {
      assert.equal(trust.isTrustedSync(wtPath3), false, '步 3 异常回滚后内存受管信任表条目必须已撤销');
    } finally {
      fs.rmSync(wtPath3, { recursive: true, force: true });
    }
    const trustAfter3 = await trust.isManagedWorktreeTrustedForInternal({ mainCwd: realRepo, wtPath: wtPath3 });
    assert.equal(trustAfter3.trusted, false, '步 3 异常回滚后受管 Worktree 信任必须已撤销');
    const branchesAfter3 = execFileSync('git', ['branch', '--list', 'gui/sub-*'], { cwd: realRepo, encoding: 'utf8' }).trim();
    assert.equal(branchesAfter3, '', '步 3 异常回滚后新建 gui/sub-* 分支必须已清理');
    const stAfter3 = proposals._getSubsessionProposalInternalStateForTest();
    assert.equal(stAfter3.attemptsByProposalId.size, 0, '步 3 异常回滚后 attemptsByProposalId 必须清空');
    assert.equal(stAfter3.pendingChildToAttempt.size, 0, '步 3 异常回滚后 pendingChildToAttempt 必须清空');
    assert.equal(stAfter3.corruptShards.has(sidStep3.toLowerCase()), false, '步 3 仅 registerSideBranch 失败不应误隔离提案分片');
    const afterList3 = await proposals.listProposalsForParent(sidStep3);
    assert.equal(afterList3.find((x) => x.id === item3.id)?.status, 'start_failed', '步 3 异常回滚后提案应转为 start_failed');

    // (b) 步 4 真实拉起存活子进程并吐出 init 后，提交写盘 writeShardStrict 抛 I/O 错误 -> 强杀真实子进程树、撤受管信任、删树与分支、清槽并隔离分片
    const sidStep4 = crypto.randomUUID();
    seedParentSession(tmpHome, realRepo, sidStep4);
    const prop4 = await proposals.createProposalFromMcp(
      { title: 'R4步4写盘失败回滚', prompt: 'rollback on step4 commit write failure', use_worktree: true },
      { parentSessionId: sidStep4, runId: 'r4-s4', turnEpoch: 1, cwd: realRepo, guiMode: 'default' },
    );
    const item4 = (await proposals.listProposalsForParent(sidStep4)).find((x) => x.id === prop4.proposal_id);

    let liveChild = null;
    let livePid = null;
    let wtPath4 = null;
    let childSid4 = null;
    let stopTurnCalledWith = null;
    try {
      await assert.rejects(
        () => proposals.startProposalById(
          item4.id,
          { userConfirmed: true, nonce: item4.nonce, expectedUpdatedAt: item4.updatedAt },
          {
            startTurnFn: async (_chatBody, internalCtx) => {
              childSid4 = internalCtx.newSessionId;
              wtPath4 = internalCtx.managedWorktree?.wtPath || null;
              assert.ok(wtPath4 && fs.existsSync(wtPath4), '步 4 拉起子进程时 Worktree 应已存在');
              liveChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
                detached: process.platform !== 'win32',
                stdio: 'ignore',
              });
              livePid = liveChild.pid;
              assert.ok(Number.isSafeInteger(livePid) && livePid > 0);
              // 立即触发匹配的 init 帧进入步 4 提交落盘
              internalCtx.onInit({ session_id: childSid4 });
              return { status: 200, body: { pid: 'proc-r4-step4-live' } };
            },
            procCliPidFn: (id) => (id === 'proc-r4-step4-live' ? livePid : null),
            sessionCliPidsFn: () => (livePid ? [livePid] : []),
            stopTurnFn: (id) => { stopTurnCalledWith = id; },
            closePersistentFn: async () => {},
            writeShardFn: async (p, sh, hk, realWrite) => {
              if (sh.proposals.some((r) => r.id === item4.id && r.status === 'started')) {
                throw Object.assign(new Error('simulated EIO on step4 commit write'), { code: 'STORAGE_IO_FAILED', status: 500 });
              }
              return realWrite(p, sh, hk);
            },
          },
        ),
        (e) => e?.status === 500 && e?.code === 'STORAGE_IO_FAILED',
      );

      // 等待内核回收信号并断言真实子进程已被彻底终止
      const killDeadline = Date.now() + 3000;
      let stillAlive = true;
      while (Date.now() < killDeadline) {
        try {
          process.kill(livePid, 0);
          await new Promise((r) => setTimeout(r, 40));
        } catch {
          stillAlive = false;
          break;
        }
      }
      assert.equal(stopTurnCalledWith, 'proc-r4-step4-live', '步 4 写盘失败回滚必须调用 stopTurnFn');
      assert.equal(stillAlive, false, `步 4 写盘失败回滚必须彻底强杀已拉起子进程 pid=${livePid}`);
      assert.ok(wtPath4 && !fs.existsSync(wtPath4), '步 4 异常回滚后新建 Worktree 目录必须已删除');
      fs.mkdirSync(wtPath4, { recursive: true });
      try {
        assert.equal(trust.isTrustedSync(wtPath4), false, '步 4 异常回滚后内存受管信任表条目必须已撤销');
      } finally {
        fs.rmSync(wtPath4, { recursive: true, force: true });
      }
      const trustAfter4 = await trust.isManagedWorktreeTrustedForInternal({ mainCwd: realRepo, wtPath: wtPath4 });
      assert.equal(trustAfter4.trusted, false, '步 4 异常回滚后受管 Worktree 信任必须已撤销');
      const branchesAfter4 = execFileSync('git', ['branch', '--list', 'gui/sub-*'], { cwd: realRepo, encoding: 'utf8' }).trim();
      assert.equal(branchesAfter4, '', '步 4 异常回滚后新建 gui/sub-* 分支必须已清理');
      assert.equal(await sbMod.getSideBranchAsync(childSid4), null, '步 4 异常回滚后已注册的 side-branches 映射必须已移除');
      const stAfter4 = proposals._getSubsessionProposalInternalStateForTest();
      assert.equal(stAfter4.attemptsByProposalId.size, 0, '步 4 异常回滚后 attemptsByProposalId 必须清空');
      assert.equal(stAfter4.pendingChildToAttempt.size, 0, '步 4 异常回滚后 pendingChildToAttempt 必须清空');
      assert.equal(stAfter4.corruptShards.has(sidStep4.toLowerCase()), true, '步 4 提交写盘失败必须标记分片损坏隔离');

      const propSrc = fs.readFileSync(path.join(root, 'server/services/subsession-proposals.js'), 'utf8');
      assert.ok(propSrc.includes('catch (unexpectedErr)'), '步 2–4 外层必须具备 catch 兜底防异常逃逸');
      assert.ok(propSrc.includes('if (!rolledBack && !committed)'), '外层 catch 兜底须按 rolledBack/committed 幂等触发回滚');
    } finally {
      if (livePid) {
        try { process.kill(livePid, 'SIGKILL'); } catch {}
      }
    }
  });

  // ── 24. R4-建议 1 & 裁判建议 2: worktree-ops 全链路 killTreeOnTimeout 透传与路由层 applyTauriCorsIfEligible 双轨收口 ──
  await test('24. R4-建议 1 worktree-ops 全路径透传 killTreeOnTimeout 与裁判建议 2 路由 Tauri CORS 双轨核验', async () => {
    const wtOpsSrc = fs.readFileSync(path.join(root, 'server/services/worktree-ops.js'), 'utf8');
    assert.ok(wtOpsSrc.includes('export async function findGitRoot(start, { signal, timeoutMs = 5000, killTreeOnTimeout = false } = {})'));
    assert.ok(wtOpsSrc.includes("gitIn(cwd, ['rev-parse', '--git-common-dir'], { timeout: timeoutMs, signal, killTreeOnTimeout })"));
    assert.ok(wtOpsSrc.includes('export async function hasGitHead(root, { signal, timeoutMs = 5000, killTreeOnTimeout = false } = {})'));
    assert.ok(wtOpsSrc.includes("gitIn(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { timeout: timeoutMs, signal, killTreeOnTimeout })"));
    assert.ok(wtOpsSrc.includes('export async function verifyBaseRef(root, baseRef, { signal, timeoutMs = 5000, killTreeOnTimeout = false } = {})'));
    assert.ok(wtOpsSrc.includes('{ timeout: timeoutMs, signal, killTreeOnTimeout }'));

    const createStart = wtOpsSrc.indexOf('export async function createManagedWorktree(');
    const createEnd = wtOpsSrc.indexOf('export async function inspectWorktreeChanges(');
    const createSlice = wtOpsSrc.slice(createStart, createEnd);
    assert.ok(createSlice.includes('findGitRoot(cwd, { signal, timeoutMs: Math.min(timeoutMs, 5000), killTreeOnTimeout })'));
    assert.ok(createSlice.includes('hasGitHead(root, { signal, timeoutMs: Math.min(timeoutMs, 5000), killTreeOnTimeout })'));
    assert.ok(createSlice.includes('verifyBaseRef(root, raw, { signal, timeoutMs: Math.min(timeoutMs, 5000), killTreeOnTimeout })'));
    assert.ok(createSlice.includes("gitIn(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], {\n      timeout: Math.min(timeoutMs, 5000),\n      signal,\n      killTreeOnTimeout,\n    })"));
    assert.ok(createSlice.includes("gitIn(root, ['branch', '-D', '--', branch], { timeout: Math.min(timeoutMs, 10_000), signal, killTreeOnTimeout })"));
    assert.ok(createSlice.includes("gitIn(target, ['rev-parse', 'HEAD'], { timeout: 5000, signal, killTreeOnTimeout })"));

    const removeStart = wtOpsSrc.indexOf('export async function removeManagedWorktree(');
    const removeEnd = wtOpsSrc.indexOf('export const gitIdentityEnv =');
    const removeSlice = wtOpsSrc.slice(removeStart, removeEnd);
    assert.ok(removeSlice.includes('findGitRoot(cwd, { signal, timeoutMs: 5000, killTreeOnTimeout })'));

    const routeSrc = fs.readFileSync(path.join(root, 'server/routes/subsession-proposals.js'), 'utf8');
    const corsIdx = routeSrc.indexOf('function applyTauriCorsIfEligible(');
    const corsEnd = routeSrc.indexOf('function accessGuard(');
    const corsSlice = routeSrc.slice(corsIdx, corsEnd);
    assert.ok(corsSlice.includes('req?.hasDotDotSegment === true'), '路由 applyTauriCorsIfEligible 必须拒绝含 .. 段请求');
    assert.ok(
      corsSlice.includes('!isCanonicalProposalPath(req?.normalizedPath) || !isCanonicalProposalPath(req?.literalPath)'),
      '路由 applyTauriCorsIfEligible 必须执行 normalizedPath 与 literalPath 双轨 AND 核验',
    );
  });
} finally {
  proposals._resetSubsessionProposalsForTest();
  process.env.HOME = origHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
}

console.log(`\ncheck-r366-suggest-subsession-card: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
