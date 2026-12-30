#!/usr/bin/env node
// r365-sidebranch-antigravity-ux 白盒单元测试：
// 覆盖 4 类 action 隧道策略、401->403->413/400->404->500 校验序、断连清理、单向锁序固化、
// 零工具槽回收、progress 不截断继承前缀与跨页 inheritanceSummary、以及前端布局比例/白名单纯逻辑。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import express from 'express';

import {
  enforceSideBranchTunnelPolicy,
  evaluateManagedTunnelPolicy,
  pathNormalizationMiddleware,
  localOnlyAndScopeGateMiddleware,
  matchesApiPrefix,
} from '../../server/services/local-only-gate.js';
import {
  setActiveManagedTunnel,
  clearActiveManagedTunnel,
} from '../../server/services/auth.js';
import {
  findSafeBranchAnchor,
  promoteSideBranch,
  registerSideBranch,
  getSideBranchAsync,
  onSideBranchModeChange,
  _resetSideBranchesCacheForTest,
} from '../../server/services/side-branches.js';
import sideBranchesRouter, {
  probeSessionFileStrict,
  sideBranchBodyErrorHandler,
  _resetCreateRateLimitForTest,
} from '../../server/routes/side-branches.js';
import {
  retireRunningNoToolsSlots,
} from '../../server/routes/chat.js';
import {
  getSessionMessages,
  _resetParsedSessionCacheForTest,
} from '../../server/services/session-reader.js';
import {
  STORAGE_KEY_SIDE_BRANCH_SPLIT_RATIO,
  DEFAULT_SIDE_BRANCH_SPLIT_RATIO,
  readSideBranchSplitRatio,
  writeSideBranchSplitRatio,
  resetAllLayoutDims,
} from '../../client/src/utils/layoutDims.js';
import {
  queueKeyFor,
  isDraftQueueKey,
} from '../../client/src/utils/steerQueue.js';
import {
  useStore,
  mustForceNoToolsByAuth,
  canCreateSideBranchByAuth,
  canPromoteSideBranchByAuth,
} from '../../client/src/stores/sessionStore.js';
import {
  createSessionHistoryCache,
  sessionHistoryCache,
} from '../../client/src/utils/sessionHistoryCache.js';

function makeTempHome(prefix = 'cgui-r365-unit-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(dir, '.claude', 'projects'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.claude-gui'), { recursive: true });
  return dir;
}

function withTempHome(fn) {
  const origHome = process.env.HOME;
  const origUserProfile = process.env.USERPROFILE;
  const home = makeTempHome();
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  _resetSideBranchesCacheForTest();
  _resetParsedSessionCacheForTest();
  _resetCreateRateLimitForTest();
  return Promise.resolve()
    .then(() => fn(home))
    .finally(() => {
      clearActiveManagedTunnel();
      _resetSideBranchesCacheForTest();
      _resetParsedSessionCacheForTest();
      _resetCreateRateLimitForTest();
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
      if (origUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = origUserProfile;
      try { fs.rmSync(home, { recursive: true, force: true }); } catch {}
    });
}

function writeJsonl(filePath, lines) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
}

function makeManagedTunnelReq(method, urlPath, headers = {}) {
  return {
    method,
    url: urlPath,
    originalUrl: urlPath,
    normalizedPath: urlPath.toLowerCase(),
    literalPath: urlPath.toLowerCase(),
    headers: {
      host: 'unit-r365.trycloudflare.com',
      'cf-ray': 'r365-unit-ray',
      ...headers,
    },
    socket: { remoteAddress: '127.0.0.1' },
  };
}

function httpRequest(port, { method = 'GET', reqPath = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null || body === undefined
      ? null
      : (Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8'));
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers: {
        ...(payload ? { 'Content-Length': String(payload.length) } : {}),
        ...headers,
      },
    }, (res) => {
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
    if (payload) req.write(payload);
    req.end();
  });
}

test('R365-U01 enforceSideBranchTunnelPolicy 显式覆盖 4 类 action（create/patch/summarize/promote）', () => {
  try {
    setActiveManagedTunnel({
      hostname: 'unit-r365.trycloudflare.com',
      accessProfile: 'readonly-approve',
    });
    for (const action of ['create', 'patch', 'summarize', 'promote']) {
      const req = makeManagedTunnelReq(action === 'patch' ? 'PATCH' : 'POST', '/api/side-branches');
      const v = enforceSideBranchTunnelPolicy(req, { action });
      assert.equal(v.allowed, false, `readonly-approve 必须拦 ${action}`);
      assert.equal(v.status, 403);
      assert.equal(v.code, 'TUNNEL_SCOPE_RESTRICTED');
    }

    setActiveManagedTunnel({
      hostname: 'unit-r365.trycloudflare.com',
      accessProfile: 'standard',
    });
    // promote 禁止
    const vPromote = enforceSideBranchTunnelPolicy(
      makeManagedTunnelReq('POST', `/api/side-branches/${randomUUID()}/promote`),
      { action: 'promote' },
    );
    assert.equal(vPromote.allowed, false);
    assert.equal(vPromote.code, 'TUNNEL_SCOPE_RESTRICTED');
    assert.equal(
      evaluateManagedTunnelPolicy('standard', 'POST', `/api/side-branches/${randomUUID()}/promote`).allowed,
      false,
    );

    // summarize 放行
    assert.equal(
      enforceSideBranchTunnelPolicy(makeManagedTunnelReq('POST', `/api/side-branches/${randomUUID()}/summarize`), { action: 'summarize' }).allowed,
      true,
    );

    // create：入口放行；显式 noTools:false 拒 403；省略 noTools 强制 forceNoTools:true；noTools:true 放行
    const createReq = makeManagedTunnelReq('POST', '/api/side-branches');
    assert.equal(enforceSideBranchTunnelPolicy(createReq, { action: 'create' }).allowed, true);
    const vCreateFalse = enforceSideBranchTunnelPolicy(createReq, { action: 'create', createBody: { noTools: false } });
    assert.equal(vCreateFalse.allowed, false);
    assert.equal(vCreateFalse.code, 'TUNNEL_SCOPE_RESTRICTED');
    const vCreateOmit = enforceSideBranchTunnelPolicy(createReq, { action: 'create', createBody: {} });
    assert.equal(vCreateOmit.allowed, true);
    assert.equal(vCreateOmit.forceNoTools, true);
    const vCreateTrue = enforceSideBranchTunnelPolicy(createReq, { action: 'create', createBody: { noTools: true } });
    assert.equal(vCreateTrue.allowed, true);

    // patch：入口放行；显式 noTools:false 一律 403（即使 currentBranch 原来为 false）
    const patchReq = makeManagedTunnelReq('PATCH', `/api/side-branches/${randomUUID()}`);
    assert.equal(enforceSideBranchTunnelPolicy(patchReq, { action: 'patch' }).allowed, true);
    const vPatchFalse = enforceSideBranchTunnelPolicy(patchReq, {
      action: 'patch',
      currentBranch: { sessionId: randomUUID(), noTools: false },
      patchBody: { noTools: false },
    });
    assert.equal(vPatchFalse.allowed, false);
    assert.equal(vPatchFalse.code, 'TUNNEL_SCOPE_RESTRICTED');
    assert.equal(
      enforceSideBranchTunnelPolicy(patchReq, { action: 'patch', patchBody: { notifyParent: true } }).allowed,
      true,
    );

    // lan-parity 全放行
    setActiveManagedTunnel({
      hostname: 'unit-r365.trycloudflare.com',
      accessProfile: 'lan-parity',
    });
    for (const action of ['create', 'patch', 'summarize', 'promote']) {
      assert.equal(
        enforceSideBranchTunnelPolicy(makeManagedTunnelReq('POST', '/api/side-branches'), {
          action,
          createBody: { noTools: false },
          patchBody: { noTools: false },
        }).allowed,
        true,
      );
    }

    // matchesApiPrefix 段边界不误伤 /api/side-branches-xxx
    assert.equal(matchesApiPrefix({ normalizedPath: '/api/side-branches/123/promote' }, '/api/side-branches'), true);
    assert.equal(matchesApiPrefix({ normalizedPath: '/api/side-branches-extra' }, '/api/side-branches'), false);
  } finally {
    clearActiveManagedTunnel();
  }
});

test('R365-U02 校验顺序 401 -> 端点级 403 -> 413/400 -> 字段级 403 -> 404 -> 500', async () => {
  await withTempHome(async (home) => {
    const projectHash = 'proj-u02';
    const parentSid = randomUUID();
    const branchSid = randomUUID();
    const projDir = path.join(home, '.claude', 'projects', projectHash);
    writeJsonl(path.join(projDir, `${parentSid}.jsonl`), [
      { type: 'user', uuid: randomUUID(), message: { role: 'user', content: 'hi' } },
      { type: 'assistant', uuid: randomUUID(), message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } },
    ]);
    writeJsonl(path.join(projDir, `${branchSid}.jsonl`), [
      { type: 'user', uuid: randomUUID(), message: { role: 'user', content: 'hi' } },
    ]);
    await registerSideBranch({
      sessionId: branchSid,
      parentSessionId: parentSid,
      forkedFromSessionId: parentSid,
      projectHash,
      forkedAtUuid: null,
      parentPermissionMode: 'default',
      maxPermissionClass: 'guarded',
      notifyParent: false,
      noTools: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    let requireAuth = false;
    const app = express();
    app.use(pathNormalizationMiddleware);
    app.use((req, res, next) => {
      if (requireAuth && req.headers.authorization !== 'Bearer valid') {
        return res.status(401).json({ ok: false, code: 'UNAUTHORIZED', error: '未认证' });
      }
      return next();
    });
    app.use(localOnlyAndScopeGateMiddleware);
    app.use('/api', sideBranchesRouter);
    app.use('/api', sideBranchBodyErrorHandler);

    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    try {
      // 1. 401 先于 403
      requireAuth = true;
      setActiveManagedTunnel({ hostname: 'unit-r365.trycloudflare.com', accessProfile: 'readonly-approve' });
      const r401 = await httpRequest(port, {
        method: 'POST',
        reqPath: `/api/side-branches/${branchSid}/promote`,
        headers: { Host: 'unit-r365.trycloudflare.com', 'cf-ray': 'ray1', 'Content-Type': 'application/json' },
        body: '{bad-json',
      });
      assert.equal(r401.status, 401);

      // 2. 端点级 403 早于 413/400（standard 升格传畸形 JSON 或 >1MiB 依然返 403）
      requireAuth = false;
      setActiveManagedTunnel({ hostname: 'unit-r365.trycloudflare.com', accessProfile: 'standard' });
      const r403Early = await httpRequest(port, {
        method: 'POST',
        reqPath: `/api/side-branches/${branchSid}/promote`,
        headers: { Host: 'unit-r365.trycloudflare.com', 'cf-ray': 'ray2', 'Content-Type': 'application/json' },
        body: '{malformed',
      });
      assert.equal(r403Early.status, 403);
      assert.equal(r403Early.json?.code, 'TUNNEL_SCOPE_RESTRICTED');

      // 3. 413 超 1 MiB 映射 SIDE_BRANCH_PAYLOAD_TOO_LARGE
      clearActiveManagedTunnel();
      const bigBody = JSON.stringify({ projectHash, pad: 'x'.repeat(1100 * 1024) });
      const r413 = await httpRequest(port, {
        method: 'POST',
        reqPath: `/api/side-branches/${branchSid}/promote`,
        headers: { 'Content-Type': 'application/json' },
        body: bigBody,
      });
      assert.equal(r413.status, 413);
      assert.equal(r413.json?.code, 'SIDE_BRANCH_PAYLOAD_TOO_LARGE');

      // 4. 400 畸形 JSON / __proto__ / 非法 UUID
      const r400Json = await httpRequest(port, {
        method: 'POST',
        reqPath: `/api/side-branches/${branchSid}/promote`,
        headers: { 'Content-Type': 'application/json' },
        body: '{"projectHash":',
      });
      assert.equal(r400Json.status, 400);
      assert.equal(r400Json.json?.code, 'SIDE_BRANCH_INVALID_INPUT');

      const r400Proto = await httpRequest(port, {
        method: 'POST',
        reqPath: `/api/side-branches/${branchSid}/promote`,
        headers: { 'Content-Type': 'application/json' },
        body: `{"projectHash":"${projectHash}","__proto__":{"polluted":true}}`,
      });
      assert.equal(r400Proto.status, 400);
      assert.equal(r400Proto.json?.code, 'SIDE_BRANCH_INVALID_INPUT');
      assert.equal(({}).polluted, undefined);

      // 5. standard 下 POST / PATCH 显式 noTools:false 在 400 校验后返字段级 403
      setActiveManagedTunnel({ hostname: 'unit-r365.trycloudflare.com', accessProfile: 'standard' });
      const r400Type = await httpRequest(port, {
        method: 'POST',
        reqPath: '/api/side-branches',
        headers: { Host: 'unit-r365.trycloudflare.com', 'cf-ray': 'ray3', 'Content-Type': 'application/json' },
        body: JSON.stringify({ parentSessionId: parentSid, projectHash, noTools: 'false' }),
      });
      assert.equal(r400Type.status, 400);
      assert.equal(r400Type.json?.code, 'SIDE_BRANCH_INVALID_INPUT');

      const r403Create = await httpRequest(port, {
        method: 'POST',
        reqPath: '/api/side-branches',
        headers: { Host: 'unit-r365.trycloudflare.com', 'cf-ray': 'ray4', 'Content-Type': 'application/json' },
        body: JSON.stringify({ parentSessionId: parentSid, projectHash, noTools: false }),
      });
      assert.equal(r403Create.status, 403);
      assert.equal(r403Create.json?.code, 'TUNNEL_SCOPE_RESTRICTED');

      const r403Patch = await httpRequest(port, {
        method: 'PATCH',
        reqPath: `/api/side-branches/${branchSid}`,
        headers: { Host: 'unit-r365.trycloudflare.com', 'cf-ray': 'ray5', 'Content-Type': 'application/json' },
        body: JSON.stringify({ noTools: false }),
      });
      assert.equal(r403Patch.status, 403);
      assert.equal(r403Patch.json?.code, 'TUNNEL_SCOPE_RESTRICTED');

      // 6. 404 SIDE_BRANCH_NOT_FOUND / 404 SESSION_NOT_FOUND（跨区 & 软链）
      clearActiveManagedTunnel();
      const r404NotBranch = await httpRequest(port, {
        method: 'POST',
        reqPath: `/api/side-branches/${randomUUID()}/promote`,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectHash }),
      });
      assert.equal(r404NotBranch.status, 404);
      assert.equal(r404NotBranch.json?.code, 'SIDE_BRANCH_NOT_FOUND');

      const r404WrongProj = await httpRequest(port, {
        method: 'POST',
        reqPath: `/api/side-branches/${branchSid}/promote`,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectHash: 'other-project' }),
      });
      assert.equal(r404WrongProj.status, 404);
      assert.equal(r404WrongProj.json?.code, 'SESSION_NOT_FOUND');

      // 7. 500 STORAGE_WRITE_FAILED（prefs 损坏导致受限权限固化失败并中止升格）
      fs.writeFileSync(path.join(home, '.claude-gui', 'prefs.json'), '{broken-json', 'utf8');
      const r500 = await httpRequest(port, {
        method: 'POST',
        reqPath: `/api/side-branches/${branchSid}/promote`,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectHash }),
      });
      assert.equal(r500.status, 500);
      assert.equal(r500.json?.code, 'STORAGE_WRITE_FAILED');
      // 中止后支线映射仍完好保留
      assert.ok(await getSideBranchAsync(branchSid));
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});

test('R365-U03 findSafeBranchAnchor 默认落盘 anchorUuid、单向锁序固化与 onSideBranchModeChange 批量降写 prefs', async () => {
  await withTempHome(async (home) => {
    const u1 = randomUUID();
    const a1 = randomUUID();
    const anchor = findSafeBranchAnchor([
      { type: 'user', uuid: u1, parentUuid: null, message: { role: 'user', content: 'q1' } },
      { type: 'assistant', uuid: a1, parentUuid: u1, message: { role: 'assistant', content: [{ type: 'text', text: 'a1' }] } },
    ]);
    assert.equal(anchor.ok, true);
    assert.equal(anchor.upToUuid, null);
    assert.equal(anchor.anchorUuid, a1, '未传 explicitUpToUuid 时 anchorUuid 须为活跃链末条 UUID');

    const projectHash = 'proj-u03';
    const parentSid = randomUUID();
    const branchSid = randomUUID();
    const projDir = path.join(home, '.claude', 'projects', projectHash);
    writeJsonl(path.join(projDir, `${parentSid}.jsonl`), [
      { type: 'user', uuid: u1, message: { role: 'user', content: 'q1' } },
    ]);
    writeJsonl(path.join(projDir, `${branchSid}.jsonl`), [
      { type: 'user', uuid: randomUUID(), message: { role: 'user', content: 'b1' } },
    ]);
    // 预置 prefs：支线原为 permissive (bypassPermissions)
    fs.writeFileSync(
      path.join(home, '.claude-gui', 'prefs.json'),
      JSON.stringify({ sessionSync: { permissionModes: { [branchSid]: 'bypassPermissions' }, modelPins: {}, effortPins: {} } }),
      'utf8',
    );
    await registerSideBranch({
      sessionId: branchSid,
      parentSessionId: parentSid,
      forkedFromSessionId: parentSid,
      projectHash,
      forkedAtUuid: u1,
      parentPermissionMode: 'bypassPermissions',
      maxPermissionClass: 'permissive',
      notifyParent: false,
      noTools: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    // 父会话收紧 -> 单向锁序批量降写支线 prefs 并收紧 maxPermissionClass
    await onSideBranchModeChange({ sessionId: parentSid, mode: 'plan' });
    const afterTighten = await getSideBranchAsync(branchSid);
    assert.equal(afterTighten.maxPermissionClass, 'guarded');
    const prefsAfterTighten = JSON.parse(fs.readFileSync(path.join(home, '.claude-gui', 'prefs.json'), 'utf8'));
    assert.equal(prefsAfterTighten.sessionSync.permissionModes[branchSid], 'plan');

    // 若磁盘 prefs 意外漂移回 bypassPermissions，升格必须原位固化为 guarded 档位
    prefsAfterTighten.sessionSync.permissionModes[branchSid] = 'bypassPermissions';
    fs.writeFileSync(path.join(home, '.claude-gui', 'prefs.json'), JSON.stringify(prefsAfterTighten), 'utf8');

    const promoted = await promoteSideBranch(branchSid, {
      projectHash,
      probeFile: probeSessionFileStrict,
    });
    assert.equal(promoted.ok, true);
    assert.equal(promoted.previousParentSessionId, parentSid);
    assert.equal(promoted.syncedSessionSync?.permissionModes?.[branchSid], 'plan');
    assert.equal(await getSideBranchAsync(branchSid), null);
    const prefsAfterPromote = JSON.parse(fs.readFileSync(path.join(home, '.claude-gui', 'prefs.json'), 'utf8'));
    assert.equal(prefsAfterPromote.sessionSync.permissionModes[branchSid], 'plan');
  });
});

test('R365-U04 retireRunningNoToolsSlots 精准标记运行中/占位中零工具槽，不误伤普通工具槽', () => {
  const sid = randomUUID();
  const otherSid = randomUUID();
  const procs = new Map([
    [1, { sessionId: sid, noTools: true, idle: false, closing: false, pumpEnded: false, exitCode: null, retireAfterTurn: false }],
    [2, { sessionId: sid, noTools: false, idle: false, closing: false, pumpEnded: false, exitCode: null, retireAfterTurn: false }],
    [3, { sessionId: sid, noTools: true, idle: true, reservedBy: 'chat-1', closing: false, pumpEnded: false, exitCode: null, retireAfterTurn: false }],
    [4, { sessionId: otherSid, noTools: true, idle: false, closing: false, pumpEnded: false, exitCode: null, retireAfterTurn: false }],
  ]);
  retireRunningNoToolsSlots(sid, procs);
  assert.equal(procs.get(1).retireAfterTurn, true, '运行中零工具槽须标 retireAfterTurn');
  assert.equal(procs.get(2).retireAfterTurn, false, '非零工具槽不受影响');
  assert.equal(procs.get(3).retireAfterTurn, true, '占位中零工具槽须标 retireAfterTurn');
  assert.equal(procs.get(4).retireAfterTurn, false, '其他会话槽不受影响');
});

test('R365-U05 session-reader：progress 与 turn_duration 不截断继承前缀、多记录 coveredUuids 与跨页 inheritanceSummary', async () => {
  await withTempHome(async (home) => {
    const projectHash = 'proj-u05';
    const parentSid = randomUUID();
    const branchSid = randomUUID();
    const projDir = path.join(home, '.claude', 'projects', projectHash);

    const pu1 = randomUUID();
    const pa1 = randomUUID();
    const puRes1 = randomUUID();
    const pa2 = randomUUID();
    const pu2 = randomUUID();
    const pa3 = randomUUID();

    const bu1 = randomUUID();
    const ba1 = randomUUID();
    const buRes1 = randomUUID();
    const ba2 = randomUUID();
    const bu2 = randomUUID();
    const ba3 = randomUUID();
    const ownU1 = randomUUID();
    const ownA1 = randomUUID();

    writeJsonl(path.join(projDir, `${branchSid}.jsonl`), [
      { type: 'user', uuid: bu1, parentUuid: null, timestamp: '2026-01-01T00:00:01Z', forkedFrom: { sessionId: parentSid, messageUuid: pu1 }, message: { role: 'user', content: '继承提问1' } },
      { type: 'assistant', uuid: ba1, parentUuid: bu1, timestamp: '2026-01-01T00:00:02Z', forkedFrom: { sessionId: parentSid, messageUuid: pa1 }, message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: 'a.txt' } }] } },
      // 无 forkedFrom 的 progress 与 system/turn_duration 严禁截断单调继承前缀
      { type: 'progress', uuid: randomUUID(), parentUuid: ba1, timestamp: '2026-01-01T00:00:03Z', data: { type: 'tool_progress' } },
      { type: 'user', uuid: buRes1, parentUuid: ba1, timestamp: '2026-01-01T00:00:04Z', forkedFrom: { sessionId: parentSid, messageUuid: puRes1 }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'file body' }] } },
      { type: 'assistant', uuid: ba2, parentUuid: buRes1, timestamp: '2026-01-01T00:00:05Z', forkedFrom: { sessionId: parentSid, messageUuid: pa2 }, message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: '继承回复1' }] } },
      { type: 'system', subtype: 'turn_duration', durationMs: 1200, uuid: randomUUID(), timestamp: '2026-01-01T00:00:06Z' },
      { type: 'user', uuid: bu2, parentUuid: ba2, timestamp: '2026-01-01T00:00:07Z', forkedFrom: { sessionId: parentSid, messageUuid: pu2 }, message: { role: 'user', content: '继承提问2' } },
      { type: 'assistant', uuid: ba3, parentUuid: bu2, timestamp: '2026-01-01T00:00:08Z', forkedFrom: { sessionId: parentSid, messageUuid: pa3 }, message: { id: 'm3', role: 'assistant', content: [{ type: 'text', text: '继承回复2' }] } },
      // 支线自身新对话（无 forkedFrom）
      { type: 'user', uuid: ownU1, parentUuid: ba3, timestamp: '2026-01-01T00:00:09Z', message: { role: 'user', content: '支线新问题' } },
      { type: 'assistant', uuid: ownA1, parentUuid: ownU1, timestamp: '2026-01-01T00:00:10Z', message: { id: 'm4', role: 'assistant', content: [{ type: 'text', text: '支线新回答' }] } },
    ]);

    const full = await getSessionMessages(branchSid, projectHash, { limit: 50 });
    assert.equal(full.inheritanceSummary?.inheritedTurnCount, 2, 'progress 与 system 行不得截断第 2 轮继承统计');
    assert.equal(full.inheritanceSummary?.inheritedItemCount, 4);
    assert.equal(full.inheritanceSummary?.lastInheritedParentUuid, pa3);

    const turn1 = full.messages.find((m) => m.uuid === ba1);
    assert.equal(turn1?.inherited, true);
    assert.equal(turn1?.forkedFromUuid, pa2, '多记录继承 turn 取覆盖记录末条 forkedFrom.messageUuid');
    assert.deepEqual(turn1?.coveredUuids, [ba1, buRes1, ba2], 'coveredUuids 须完整覆盖 tool_use + tool_result + 后续 assistant');

    const turn2 = full.messages.find((m) => m.uuid === ba3);
    assert.equal(turn2?.inherited, true);
    assert.equal('coveredUuids' in turn2, false, '单条记录构成的 turn 严格省略 coveredUuids');

    const ownUser = full.messages.find((m) => m.uuid === ownU1);
    assert.equal('inherited' in ownUser, false, '非继承消息严格省略 inherited');

    // 仅拉尾部 2 条（全为支线新对话，未触及继承前缀）仍须返回跨页 inheritanceSummary
    const tail = await getSessionMessages(branchSid, projectHash, { limit: 2 });
    assert.equal(tail.messages.length, 2);
    assert.equal(tail.messages.some((m) => m.inherited === true), false);
    assert.deepEqual(tail.inheritanceSummary, full.inheritanceSummary);
  });
});

test('R365-U06 前端纯逻辑：layoutDims 支线比例钳位/重置与 steerQueue 草稿支线隔离键', () => {
  const store = new Map();
  const mockStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
  };
  assert.equal(readSideBranchSplitRatio(mockStorage), DEFAULT_SIDE_BRANCH_SPLIT_RATIO);
  assert.equal(writeSideBranchSplitRatio(0.10, mockStorage), 0.20);
  assert.equal(readSideBranchSplitRatio(mockStorage), 0.20);
  assert.equal(writeSideBranchSplitRatio(0.85, mockStorage), 0.65);
  assert.equal(readSideBranchSplitRatio(mockStorage), 0.65);
  store.set(STORAGE_KEY_SIDE_BRANCH_SPLIT_RATIO, 'not-a-number');
  assert.equal(readSideBranchSplitRatio(mockStorage), DEFAULT_SIDE_BRANCH_SPLIT_RATIO);

  writeSideBranchSplitRatio(0.35, mockStorage);
  assert.equal(store.has(STORAGE_KEY_SIDE_BRANCH_SPLIT_RATIO), true);
  resetAllLayoutDims(mockStorage, null);
  assert.equal(store.has(STORAGE_KEY_SIDE_BRANCH_SPLIT_RATIO), false);

  const draftKey = queueKeyFor({ sideBranchDraft: true, draftId: 'sb-draft-1', sessionId: null, projectHash: 'h1' });
  assert.equal(draftKey, 'sb-draft:sb-draft-1');
  assert.equal(isDraftQueueKey(draftKey), true);
});

test('R365-U07 POST /api/side-branches 断连/中止三检：客户端提前断开不写元数据、零孤儿残留且不误删母会话', async () => {
  await withTempHome(async (home) => {
    const projectHash = 'proj-u07';
    const parentSid = randomUUID();
    const projDir = path.join(home, '.claude', 'projects', projectHash);
    const parentFile = path.join(projDir, `${parentSid}.jsonl`);
    writeJsonl(parentFile, [
      { type: 'user', uuid: randomUUID(), parentUuid: null, timestamp: '2026-01-01T00:00:01Z', message: { role: 'user', content: 'u07 q' } },
      { type: 'assistant', uuid: randomUUID(), parentUuid: null, timestamp: '2026-01-01T00:00:02Z', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'u07 a' }] } },
    ]);

    const app = express();
    app.use(pathNormalizationMiddleware);
    app.use('/api', sideBranchesRouter);
    app.use('/api', sideBranchBodyErrorHandler);

    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    try {
      await new Promise((resolve) => {
        const body = JSON.stringify({ parentSessionId: parentSid, projectHash, title: 'u07-aborted' });
        const req = http.request({
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/api/side-branches',
          headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) },
        });
        req.on('error', () => resolve());
        req.write(body);
        req.end();
        setTimeout(() => {
          req.destroy();
          resolve();
        }, 15);
      });
      // 等待服务端落盘/清理收尾
      await new Promise((r) => setTimeout(r, 350));
      assert.equal(fs.existsSync(parentFile), true, '母会话文件必须完好无损');
      const jsonlFiles = fs.readdirSync(projDir).filter((f) => f.endsWith('.jsonl'));
      assert.deepEqual(jsonlFiles, [`${parentSid}.jsonl`], '断连中止后目录内不得残留任何 0 轮孤儿 jsonl');
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});

test('R365-U08 前端 Fail-Closed：mustForceNoToolsByAuth 未解析态锁死与 SideBranchControlBar 写按钮门禁', () => {
  // 未解析态与空输入一律 Fail-Closed 返回 true
  assert.equal(mustForceNoToolsByAuth(null), true);
  assert.equal(mustForceNoToolsByAuth(undefined), true);
  assert.equal(mustForceNoToolsByAuth({}), true);
  assert.equal(mustForceNoToolsByAuth({ resolved: false }), true);
  assert.equal(mustForceNoToolsByAuth({ resolved: false, isLocal: true }), true);
  // 公网受限态返回 true；本机与 lan-parity 返回 false
  assert.equal(mustForceNoToolsByAuth({ resolved: true, isLocal: false, accessProfile: 'standard' }), true);
  assert.equal(mustForceNoToolsByAuth({ resolved: true, isLocal: false, accessProfile: 'readonly-approve' }), true);
  assert.equal(mustForceNoToolsByAuth({ resolved: true, isLocal: true, accessProfile: null }), false);
  assert.equal(mustForceNoToolsByAuth({ resolved: true, isLocal: false, accessProfile: 'lan-parity' }), false);

  // 未解析态与 readonly-approve 均禁止变更与升格
  assert.equal(canCreateSideBranchByAuth({ resolved: false, isLocal: true }), false);
  assert.equal(canCreateSideBranchByAuth({ resolved: true, isLocal: false, accessProfile: 'readonly-approve' }), false);
  assert.equal(canCreateSideBranchByAuth({ resolved: true, isLocal: false, accessProfile: 'standard' }), true);
  assert.equal(canPromoteSideBranchByAuth({ resolved: true, isLocal: false, accessProfile: 'standard' }), false);
  assert.equal(canPromoteSideBranchByAuth({ resolved: true, isLocal: false, accessProfile: 'lan-parity' }), true);

  // 源码级核验 SideBranchControlBar 三个写操作与按钮均接入 canMutateBranch = canCreateSideBranchByAuth(remoteAuth)
  const uiSrc = fs.readFileSync(path.resolve('client/src/components/SideBranchUi.jsx'), 'utf8');
  assert.match(uiSrc, /const canMutateBranch = canCreateSideBranchByAuth\(remoteAuth\);/);
  assert.match(uiSrc, /const toggleTools = async \(\) => \{\s*if \(!canMutateBranch \|\|/);
  assert.match(uiSrc, /const toggleNotify = async \(\) => \{\s*if \(!canMutateBranch \|\|/);
  assert.match(uiSrc, /const handleSummarizeToParent = async \(\) => \{\s*if \(!canMutateBranch \|\|/);
  assert.match(uiSrc, /data-testid="side-branch-tools-toggle"\s+disabled=\{!canMutateBranch \|\|/);
  assert.match(uiSrc, /data-testid="side-branch-notify-toggle"\s+disabled=\{!canMutateBranch \|\|/);
  assert.match(uiSrc, /data-testid="side-branch-summarize-to-parent"\s+disabled=\{!canMutateBranch \|\|/);
});

test('R365-U09 registerSideBranch 透传 clientGone 并在拒绝时不落盘', async () => {
  await withTempHome(async () => {
    const parentSid = randomUUID();
    const branchSid = randomUUID();
    const projectHash = 'proj-u09';

    const goneRes = await registerSideBranch(
      { sessionId: branchSid, parentSessionId: parentSid, projectHash, title: 'gone' },
      { prepare: async () => ({ reject: true, clientGone: true }) },
    );
    assert.equal(goneRes?.rejected, true);
    assert.equal(goneRes?.clientGone, true, 'prepare 返回 clientGone: true 时须原样透传');
    assert.equal(await getSideBranchAsync(branchSid), null, '被拒绝的支线不得落盘');

    const normalReject = await registerSideBranch(
      { sessionId: branchSid, parentSessionId: parentSid, projectHash, title: 'reject' },
      { prepare: async () => ({ reject: true, status: 409, code: 'CONFLICT', error: 'conflict' }) },
    );
    assert.equal(normalReject?.rejected, true);
    assert.equal(normalReject?.clientGone, false, '非断连拒绝须返回 clientGone: false');
    assert.equal(normalReject?.status, 409);
    assert.equal(await getSideBranchAsync(branchSid), null);
  });
});

test('R365-U10 session-reader：支线新回合复用继承区间 tool_use_id 不被误标 inherited: true', async () => {
  await withTempHome(async (home) => {
    const projectHash = 'proj-u10';
    const parentSid = randomUUID();
    const branchSid = randomUUID();
    const projDir = path.join(home, '.claude', 'projects', projectHash);

    const pu1 = randomUUID();
    const pa1 = randomUUID();
    const puRes = randomUUID();
    const bu1 = randomUUID();
    const ba1 = randomUUID();
    const buRes = randomUUID();
    const ownU = randomUUID();
    const ownA = randomUUID();
    const reusedToolId = 'toolu_reused_across_boundary';

    writeJsonl(path.join(projDir, `${branchSid}.jsonl`), [
      {
        type: 'user',
        uuid: bu1,
        parentUuid: null,
        forkedFrom: { sessionId: parentSid, messageUuid: pu1 },
        timestamp: '2026-01-01T00:00:01Z',
        message: { role: 'user', content: 'inherited-q' },
      },
      {
        type: 'assistant',
        uuid: ba1,
        parentUuid: bu1,
        forkedFrom: { sessionId: parentSid, messageUuid: pa1 },
        timestamp: '2026-01-01T00:00:02Z',
        message: {
          id: 'msg-inh-1',
          role: 'assistant',
          content: [{ type: 'tool_use', id: reusedToolId, name: 'Read', input: { file_path: '/a' } }],
        },
      },
      {
        type: 'user',
        uuid: buRes,
        parentUuid: ba1,
        forkedFrom: { sessionId: parentSid, messageUuid: puRes },
        timestamp: '2026-01-01T00:00:03Z',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: reusedToolId, content: 'ok-inherited' }],
        },
      },
      // 支线自身新回合：复用同一个 tool_use_id，不得因命中旧 toolResultRecordMeta 而被误标 inherited
      {
        type: 'user',
        uuid: ownU,
        parentUuid: buRes,
        timestamp: '2026-01-01T00:00:10Z',
        message: { role: 'user', content: 'branch-own-q' },
      },
      {
        type: 'assistant',
        uuid: ownA,
        parentUuid: ownU,
        timestamp: '2026-01-01T00:00:11Z',
        message: {
          id: 'msg-own-1',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: reusedToolId, name: 'Read', input: { file_path: '/b' } },
            { type: 'text', text: 'branch-own-a' },
          ],
        },
      },
    ]);

    const res = await getSessionMessages(branchSid, projectHash, { limit: 20 });
    const inheritedTurn = res.messages.find((m) => m.uuid === ba1);
    const ownTurn = res.messages.find((m) => m.uuid === ownA);
    assert.equal(inheritedTurn?.inherited, true, '继承区间回合应标 inherited: true');
    assert.ok(ownTurn, '应能解析支线自身新回合');
    assert.equal('inherited' in ownTurn, false, '支线新回合复用旧 tool_use_id 不得被误标 inherited');
    assert.equal('forkedFromUuid' in ownTurn, false, '支线新回合不得携带继承区间 forkedFromUuid');
  });
});

test('R365-U11 冷启提交点并发升格重置 effectiveNoTools 与前端失败快照/定位高亮守卫', () => {
  // 1) 核验 server/routes/chat.js 冷启提交点在 if (latestBranchCold) 之前无条件重置 effectiveNoTools，
  //    并保持与 initialReuseNoTools 对比重算 coldCompatKey 的逻辑顺序。
  const chatSrc = fs.readFileSync(path.resolve('server/routes/chat.js'), 'utf8');
  const coldAnchor = chatSrc.indexOf('latestBranchCold = getSideBranchSync(sessionId);');
  assert.ok(coldAnchor > 0, '未找到冷启提交点 latestBranchCold 读取');
  const coldSlice = chatSrc.slice(coldAnchor, coldAnchor + 1200);
  const resetIdx = coldSlice.indexOf('effectiveNoTools = Boolean(latestBranchCold?.noTools === true || req.body?.noTools === true);');
  const ifBranchIdx = coldSlice.indexOf('if (latestBranchCold)');
  const compatKeyIdx = coldSlice.indexOf('const coldCompatKey = effectiveNoTools !== initialReuseNoTools');
  assert.ok(resetIdx > 0, '冷启提交点须重算 effectiveNoTools');
  assert.ok(ifBranchIdx > resetIdx, 'effectiveNoTools 重算必须位于 if (latestBranchCold) 之前，确保并发升格为 null 后恢复完整工具');
  assert.ok(compatKeyIdx > ifBranchIdx, 'coldCompatKey 须在重算 effectiveNoTools 后按变化重算');

  // 2) 核验前端草稿转正失败恢复辅助函数与定位高亮 WeakMap 防残留
  const appSrc = fs.readFileSync(path.resolve('client/src/App.jsx'), 'utf8');
  assert.match(appSrc, /const restoreDraftSendSnapshot = /);
  assert.match(appSrc, /if \(err\?\.name !== 'AbortError' && !startedPid && restoreDraftSendSnapshot\(/);
  assert.match(appSrc, /const sourceHighlightTimers = new WeakMap\(\);/);
  const hlStart = appSrc.indexOf('const highlightElement = (matchedUuid) => {');
  assert.ok(hlStart > 0, '未找到 highlightElement 实现');
  const hlSlice = appSrc.slice(hlStart, hlStart + 1200);
  assert.match(hlSlice, /sourceHighlightTimers\.get\(node\)/);
  assert.match(hlSlice, /node\.setAttribute\('data-source-highlight', '1'\)/);
  assert.doesNotMatch(hlSlice, /node\.style\.outline\s*=/, '定位高亮不得直接写内联 outline 样式');
});

test('R365-U12 sessionHistoryCache 保留 inheritanceSummary、局部 put 不清旧值、尾页 null 与升格 remove 正确清空', () => {
  const cache = createSessionHistoryCache({ initialScope: 'local' });
  const ph = 'proj-u12';
  const sid = randomUUID();
  const summary = {
    parentSessionId: randomUUID(),
    inheritedMessageCount: 6,
    inheritedTurnCount: 3,
    lastInheritedParentUuid: randomUUID(),
    forkedAtUuid: randomUUID(),
  };

  // 1) 首次尾页写入带 inheritanceSummary -> 命中缓存完整返回且纳入字节估算
  const ok1 = cache.put(ph, sid, {
    messages: [{ uuid: 'u-1', type: 'user', text: 'hi' }],
    paging: { sessionId: sid, hasMore: true, beforeCursor: 5, loaded: 1, total: 6 },
    inheritanceSummary: summary,
    tailVersion: 'v1',
    tailRequestLimit: 200,
    dirty: false,
  });
  assert.equal(ok1, true);
  const hit1 = cache.peek(ph, sid);
  assert.deepEqual(hit1?.inheritanceSummary, summary, '首次热切命中缓存必须保留 inheritanceSummary');
  assert.ok(hit1.estimatedBytes > 0);

  // 2) 局部/向前翻页 put 未传 inheritanceSummary（undefined）-> 保留已有 inheritanceSummary 且不动 tailVersion
  const ok2 = cache.put(
    ph,
    sid,
    {
      messages: [{ uuid: 'u-0', type: 'user', text: 'older' }, { uuid: 'u-1', type: 'user', text: 'hi' }],
      paging: { sessionId: sid, hasMore: false, beforeCursor: 0, loaded: 2, total: 2 },
    },
    { preserveTailMeta: true },
  );
  assert.equal(ok2, true);
  const hit2 = cache.peek(ph, sid);
  assert.deepEqual(hit2?.inheritanceSummary, summary, '局部 put 省略 inheritanceSummary 必须沿用旧值');
  assert.equal(hit2?.tailVersion, 'v1');

  // 3) 尾页全量加载显式传 null（如升格后成为普通主会话）-> 正确清除 inheritanceSummary
  const ok3 = cache.put(ph, sid, {
    messages: [{ uuid: 'u-1', type: 'user', text: 'hi' }],
    paging: { sessionId: sid, hasMore: false, beforeCursor: 0, loaded: 1, total: 1 },
    inheritanceSummary: null,
    tailVersion: 'v2',
    tailRequestLimit: 200,
    dirty: false,
  });
  assert.equal(ok3, true);
  const hit3 = cache.peek(ph, sid);
  assert.equal(hit3?.inheritanceSummary, null, '尾页显式传 null 须清除陈旧 inheritanceSummary');

  // 4) applySideBranchDelta({ op: 'remove' }) 同步清理 inheritanceSummaryBySession 与全局 sessionHistoryCache
  sessionHistoryCache.handleScopeChange('local');
  sessionHistoryCache.put(ph, sid, {
    messages: [{ uuid: 'u-1', type: 'user', text: 'hi' }],
    inheritanceSummary: summary,
  });
  useStore.setState((s) => ({
    sideBranchesById: { ...s.sideBranchesById, [sid]: { sessionId: sid, parentSessionId: summary.parentSessionId, projectHash: ph } },
    inheritanceSummaryBySession: { ...s.inheritanceSummaryBySession, [sid]: summary },
  }));
  useStore.getState().applySideBranchDelta({ op: 'remove', sessionId: sid });
  assert.equal(useStore.getState().sideBranchesById[sid], undefined);
  assert.equal(useStore.getState().inheritanceSummaryBySession[sid], undefined, '升格 remove 后须清除 inheritanceSummaryBySession');
  assert.equal(sessionHistoryCache.peek(ph, sid), null, '升格 remove 后须失效该会话历史缓存防陈旧折叠残留');
});
