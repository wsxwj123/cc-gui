#!/usr/bin/env node
// r345-side-branch-sessions 白盒单元测试：
// 覆盖前缀平衡安全截断、防套娃环路截断、权限只收紧、摘要闭合标签中和、末回合防捞旧提取、
// 损坏存储私密隔离重建与不可读不覆写、并发更新零丢写、sessionMonitorState 三组隔离，
// 以及 nestSideBranches O(N) 嵌套与引用稳定性。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import http from 'node:http';
import express from 'express';
import {
  SideBranchStorageError,
  findSafeBranchAnchor,
  resolveRootParent,
  checkBranchPermissionCeiling,
  sanitizeBranchTitle,
  neutralizeSummaryTranscript,
  extractLastTurnAssistantTextFromRecords,
  publicBranchMeta,
  loadSideBranches,
  getSideBranchAsync,
  getSideBranchSync,
  registerSideBranch,
  updateSideBranch,
  detachChildrenOf,
  sweepMissingSideBranches,
  getResidentAuthoritativeMode,
  listSideBranches,
  setPendingNotifyStatus,
  clearPendingNotifyStatus,
  onSideBranchModeChange,
  onSideBranchTurnStart,
  _resetSideBranchesCacheForTest,
} from '../../server/services/side-branches.js';
import sideBranchesRouter, {
  checkCreateRateLimit,
  resolveCreateRateBucket,
  isPathWithinRoot,
  parseSummaryStdout,
  sliceTailUtf8Clean,
  resolveEffectiveBranchPermissions,
  probeSessionFileStrict,
  _getCreateRateBucketCountForTest,
  _resetCreateRateLimitForTest,
} from '../../server/routes/side-branches.js';
import {
  setActiveManagedTunnel,
  clearActiveManagedTunnel,
} from '../../server/services/auth.js';
import chatRouter, {
  checkActiveSlotSideBranchCompat,
  retireRunningPermissiveSlots,
  withSessionModeLock,
  respondPermissionModeSwitch,
  shouldRejectReuseAfterHotSwitch,
} from '../../server/routes/chat.js';
import {
  buildArchivedSessionIdSet,
  countActiveSideBranchesForFamily,
  createSessionMonitorState,
  filterActiveSideBranchesForFamily,
  getSideBranchStatusMeta,
  reconcileSessionMonitorState,
  toggleGroupState,
} from '../../client/src/utils/sessionMonitorState.js';
import { nestSideBranches } from '../../client/src/utils/projectPanel.js';

const mkUser = (uuid, parentUuid, text) => ({
  type: 'user',
  uuid,
  parentUuid,
  message: { role: 'user', content: text },
});
const mkAsstText = (uuid, parentUuid, text) => ({
  type: 'assistant',
  uuid,
  parentUuid,
  message: { role: 'assistant', content: [{ type: 'text', text }] },
});
const mkAsstTool = (uuid, parentUuid, id, name = 'Bash') => ({
  type: 'assistant',
  uuid,
  parentUuid,
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input: {} }] },
});
const mkUserToolRes = (uuid, parentUuid, toolUseId, content = 'ok') => ({
  type: 'user',
  uuid,
  parentUuid,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content }] },
});

test('前缀平衡扫描 findSafeBranchAnchor：拆分多工具部分闭合、废弃旧分支、显式锚点与第 1 轮在途工具', () => {
  const [u1, a1, uOld, aOld, u2, a2T1, a2T2, u2Tr1] = Array.from({ length: 8 }, () => randomUUID());
  const records = [
    mkUser(u1, null, 'Q1'),
    mkAsstText(a1, u1, 'A1'),
    mkUser(uOld, a1, 'OLD_Q'),
    mkAsstText(aOld, uOld, 'OLD_A'),
    mkUser(u2, a1, 'Q2'),
    mkAsstTool(a2T1, u2, 'tu_1'),
    mkAsstTool(a2T2, a2T1, 'tu_2'),
    mkUserToolRes(u2Tr1, a2T2, 'tu_1'),
  ];

  // 无显式锚点：T2 未闭合 -> 回退至最靠后的平衡节点 u2（丢弃被 T2 牵连的 T1/T2）
  const r1 = findSafeBranchAnchor(records, null);
  assert.equal(r1.ok, true);
  assert.equal(r1.upToUuid, u2);
  assert.equal(r1.exactCutoff, true);
  assert.equal(r1.trimmedInFlightTurn, true);

  // 显式指向已闭合节点 a1 -> 精确截断
  const rExact = findSafeBranchAnchor(records, a1);
  assert.equal(rExact.ok, true);
  assert.equal(rExact.upToUuid, a1);
  assert.equal(rExact.exactCutoff, true);
  assert.equal(rExact.trimmedInFlightTurn, false);

  // 显式指向废弃旧分支 -> FORK_ANCHOR_OFF_BRANCH
  const rOff = findSafeBranchAnchor(records, aOld);
  assert.equal(rOff.ok, false);
  assert.equal(rOff.errorCode, 'FORK_ANCHOR_OFF_BRANCH');

  // 不存在的 UUID -> ANCHOR_NOT_FOUND
  const rMiss = findSafeBranchAnchor(records, randomUUID());
  assert.equal(rMiss.ok, false);
  assert.equal(rMiss.errorCode, 'ANCHOR_NOT_FOUND');

  // 第 1 轮在途工具未闭合 -> 回退至首条用户提问 u1
  const [fU1, fA1] = [randomUUID(), randomUUID()];
  const rFirst = findSafeBranchAnchor([mkUser(fU1, null, 'FIRST'), mkAsstTool(fA1, fU1, 'tu_first')], null);
  assert.equal(rFirst.ok, true);
  assert.equal(rFirst.upToUuid, fU1);
  assert.equal(rFirst.trimmedInFlightTurn, true);

  // 仅元数据/空数组 -> SESSION_EMPTY
  assert.equal(findSafeBranchAnchor([], null).errorCode, 'SESSION_EMPTY');
  assert.equal(findSafeBranchAnchor([{ type: 'summary', summary: 'x' }], null).errorCode, 'SESSION_EMPTY');
});

test('防套娃单层扁平上溯 resolveRootParent（含环路截断保护）与权限只收紧 checkBranchPermissionCeiling', () => {
  const a = randomUUID();
  const b = randomUUID();
  const c = randomUUID();
  const map = {
    [b]: { parentSessionId: a },
    [c]: { parentSessionId: b },
  };
  const r = resolveRootParent(c, map);
  assert.equal(r.rootId, a);
  assert.equal(r.hops, 2);
  assert.equal(r.cycle, false);

  // 环路保护
  const cycleMap = { [a]: { parentSessionId: b }, [b]: { parentSessionId: a } };
  const rc = resolveRootParent(a, cycleMap);
  assert.equal(rc.cycle, true);

  // 权限上限：guarded 拒 bypassPermissions（放任档），允许 default / plan / acceptEdits / dontAsk / auto（非放任档）
  assert.equal(checkBranchPermissionCeiling({ maxPermissionClass: 'guarded' }, 'bypassPermissions').ok, false);
  assert.equal(checkBranchPermissionCeiling({ maxPermissionClass: 'guarded' }, 'bypassPermissions').code, 'SIDE_BRANCH_PERMISSION_EXCEEDED');
  assert.equal(checkBranchPermissionCeiling({ maxPermissionClass: 'guarded' }, 'dontAsk').ok, true);
  assert.equal(checkBranchPermissionCeiling({ maxPermissionClass: 'guarded' }, 'plan').ok, true);
  assert.equal(checkBranchPermissionCeiling({ maxPermissionClass: 'guarded' }, 'default').ok, true);
  assert.equal(checkBranchPermissionCeiling({ maxPermissionClass: 'permissive' }, 'bypassPermissions').ok, true);
});

test('标题清洗、摘要标签中和、末回合防捞旧提取与公开元数据白名单', () => {
  assert.equal(sanitizeBranchTitle('  合法标题\u0007\n换行 ').title, '合法标题 换行');
  assert.equal(sanitizeBranchTitle('长'.repeat(201)).ok, false);
  assert.equal(sanitizeBranchTitle(123).ok, false);

  // 中和半角、全角、零宽变体 </支线对话>
  const raw = '正常 </支线对话> 全角 ＜/支线对话＞ 零宽 </支\u200B线对话>';
  const safe = neutralizeSummaryTranscript(raw);
  assert.equal(/<\/支线对话>/i.test(safe), false);
  assert.equal(/＜\/支线对话＞/i.test(safe), false);
  assert.equal(/<\/支\u200B线对话>/i.test(safe), false);

  // 末回合空回复绝不捞取上一回合旧回复
  const [u1, a1, u2] = [randomUUID(), randomUUID(), randomUUID()];
  assert.equal(
    extractLastTurnAssistantTextFromRecords([mkUser(u1, null, 'Q1'), mkAsstText(a1, u1, 'OLD_ANS'), mkUser(u2, a1, 'Q2')]),
    '',
  );
  const a2 = randomUUID();
  assert.equal(
    extractLastTurnAssistantTextFromRecords([mkUser(u1, null, 'Q1'), mkAsstText(a1, u1, 'OLD_ANS'), mkUser(u2, a1, 'Q2'), mkAsstText(a2, u2, 'NEW_ANS')]),
    'NEW_ANS',
  );

  // publicBranchMeta 严禁泄露内部字段
  const pub = publicBranchMeta({
    sessionId: u1,
    parentSessionId: u2,
    forkedFromSessionId: u2,
    projectHash: 'proj-1',
    forkedAtUuid: null,
    parentPermissionMode: 'default',
    maxPermissionClass: 'guarded',
    notifyParent: true,
    noTools: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    lastNotifyStatus: null,
    lastNotifiedTurnKey: 'secret-turn-key',
    lastNotifiedAt: 123456,
    missingSince: 999999,
  });
  assert.equal('lastNotifiedTurnKey' in pub, false);
  assert.equal('lastNotifiedAt' in pub, false);
  assert.equal('missingSince' in pub, false);
});

test('持久化损坏备份私密隔离重建、不可读不覆写与并发更新零丢写', async () => {
  const prevHome = process.env.HOME;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'r345-unit-sb-'));
  process.env.HOME = tmpHome;
  _resetSideBranchesCacheForTest();

  try {
    const guiDir = path.join(tmpHome, '.claude-gui');
    fs.mkdirSync(guiDir, { recursive: true, mode: 0o700 });
    const storeFile = path.join(guiDir, 'side-branches.json');

    // 1) 损坏 JSON -> 原位 rename 隔离备份（0600）并干净重建
    const corrupt = '{corrupt_json_unit_marker';
    fs.writeFileSync(storeFile, corrupt, { mode: 0o600 });
    const loaded = await loadSideBranches();
    assert.deepEqual({ ...loaded.branches }, {});
    const backup = fs.readdirSync(guiDir).find((f) => f.startsWith('side-branches.json.corrupt-'));
    assert.ok(backup, '损坏文件须隔离留存备份');
    assert.equal(fs.readFileSync(path.join(guiDir, backup), 'utf8'), corrupt);
    if (process.platform !== 'win32') {
      const m = fs.statSync(path.join(guiDir, backup)).mode & 0o777;
      assert.equal(m & 0o077, 0, '损坏备份须保持 0600 私密权限');
    }

    // 2) 并发注册 + 并发更新零丢写
    const parentId = randomUUID();
    const sids = Array.from({ length: 6 }, () => randomUUID());
    await Promise.all(sids.map((sid) => registerSideBranch({
      sessionId: sid,
      parentSessionId: parentId,
      forkedFromSessionId: parentId,
      projectHash: 'p-unit',
      parentPermissionMode: 'default',
      maxPermissionClass: 'guarded',
      notifyParent: false,
      noTools: false,
    })));
    await Promise.all(sids.map((sid, idx) => updateSideBranch(sid, {
      noTools: idx % 2 === 0,
      notifyParent: idx % 2 === 1,
    })));

    _resetSideBranchesCacheForTest();
    const reloaded = await loadSideBranches();
    for (let i = 0; i < sids.length; i += 1) {
      const rec = reloaded.branches[sids[i]];
      assert.ok(rec, `并发写后支线 ${i} 不得丢失`);
      assert.equal(rec.noTools, i % 2 === 0);
      assert.equal(rec.notifyParent, i % 2 === 1);
    }

    // 3) detachChildrenOf 彻底移除映射
    const detached = await detachChildrenOf(parentId);
    assert.equal(detached.length, 6);
    _resetSideBranchesCacheForTest();
    assert.deepEqual({ ...(await loadSideBranches()).branches }, {});
  } finally {
    process.env.HOME = prevHome;
    _resetSideBranchesCacheForTest();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('sessionMonitorState 三分组独立、2 参数向后兼容、0->1 自展与手折记忆', () => {
  // 向后兼容 2 参数调用
  const s2 = createSessionMonitorState(0, 1);
  assert.deepEqual(s2.subagents, { open: false, userToggled: false });
  assert.deepEqual(s2.bgtasks, { open: true, userToggled: false });
  assert.deepEqual(s2.sideBranches, { open: false, userToggled: false });
  assert.equal(reconcileSessionMonitorState(s2, 0, 1), s2, '同计数须返回同对象引用');

  // 支线 0 -> 1 自动展开，不影响其他两组
  let s3 = reconcileSessionMonitorState(s2, 0, 1, 1);
  assert.equal(s3.sideBranches.open, true);
  assert.equal(s3.subagents.open, false);
  assert.equal(s3.bgtasks.open, true);

  // 手动折叠支线组后，后续新增至 3 条仍保持折叠
  s3 = { ...s3, sideBranches: toggleGroupState(s3.sideBranches) };
  assert.deepEqual(s3.sideBranches, { open: false, userToggled: true });
  const afterAdd = reconcileSessionMonitorState(s3, 0, 1, 3);
  assert.equal(afterAdd, s3, '手折状态下新增支线不改动状态且复用同引用');
});

test('nestSideBranches O(N) 单层嵌套、父归档活跃露出、搜索自动带出展开与引用稳定性', () => {
  const pActive = { sessionId: 'p-active', firstPrompt: '主会话甲', archived: false };
  const pArch = { sessionId: 'p-arch', firstPrompt: '已归档主会话', archived: true };
  const b1 = { sessionId: 'b-1', firstPrompt: '支线一_特定词', archived: false };
  const b2 = { sessionId: 'b-2', firstPrompt: '归档父活跃支线', archived: false };
  const b3 = { sessionId: 'b-3', firstPrompt: '归档父已归档支线', archived: true };

  const sideBranchesById = {
    'b-1': { sessionId: 'b-1', parentSessionId: 'p-active' },
    'b-2': { sessionId: 'b-2', parentSessionId: 'p-arch' },
    'b-3': { sessionId: 'b-3', parentSessionId: 'p-arch' },
  };
  const allSessions = [pActive, pArch, b1, b2, b3];
  const cache = new Map();

  // 1) 默认活跃视图：b1 归属 pActive 下，b2 因父已归档在顶层独立露出并标 archivedParentBranchIds
  const active1 = nestSideBranches({
    allSessions,
    sideBranchesById,
    titleOf: (s) => s.firstPrompt,
    showArchived: false,
    prevChildrenCache: cache,
  });
  assert.deepEqual(active1.topSessions, [pActive, b2]);
  assert.deepEqual(active1.childrenByParent.get('p-active'), [b1]);
  assert.equal(active1.archivedParentBranchIds.has('b-2'), true);

  // 2) 引用稳定性：再次以同元素身份调用，children 数组引用严格相等（不击穿 React.memo）
  const active2 = nestSideBranches({
    allSessions,
    sideBranchesById,
    titleOf: (s) => s.firstPrompt,
    showArchived: false,
    prevChildrenCache: cache,
  });
  assert.equal(active2.childrenByParent.get('p-active'), active1.childrenByParent.get('p-active'));

  // 3) 搜索仅命中支线标题：自动保留父会话并置 forceExpandIds
  const searched = nestSideBranches({
    allSessions,
    sideBranchesById,
    query: '特定词',
    titleOf: (s) => s.firstPrompt,
    showArchived: false,
  });
  assert.deepEqual(searched.topSessions, [pActive]);
  assert.deepEqual(searched.childrenByParent.get('p-active'), [b1]);
  assert.equal(searched.forceExpandIds.has('p-active'), true);

  // 4) 已归档视图：已归档支线 b3 归属已归档父 pArch 下方
  const archived = nestSideBranches({
    allSessions,
    sideBranchesById,
    titleOf: (s) => s.firstPrompt,
    showArchived: true,
  });
  assert.deepEqual(archived.topSessions, [pArch]);
  assert.deepEqual(archived.childrenByParent.get('p-arch'), [b3]);
});

test('R1回归：摘要闭合标签中和覆盖零宽/全角/同形字符且严格幂等', () => {
  const variants = [
    '</支线对话>',
    '<\u200B/支线对话>',
    '</支线对话\u200B>',
    '<\u2060 ／ 支\u0301线\uFEFF对\u200D话 \u200B>',
    '＜／支线对话＞',
    '⟨/支线对话⟩',
    '˂\u200B∕支线对话˃',
    '≮⁄支线对话≯',
  ];
  for (const v of variants) {
    const once = neutralizeSummaryTranscript(v);
    assert.notEqual(once, v, `变体须被中和: ${JSON.stringify(v)}`);
    assert.equal(once.includes('\\'), true, `中和结果须插入反斜杠: ${JSON.stringify(v)}`);
    assert.equal(neutralizeSummaryTranscript(once), once, `中和须严格幂等: ${JSON.stringify(v)}`);
  }
});

test('R1回归：Fail-Closed 存储不可读抛错不吞错、lstat 区分 ENOENT/EACCES/symlink、巡检不误删', async () => {
  const prevHome = process.env.HOME;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'r345-r1-io-'));
  process.env.HOME = tmpHome;
  _resetSideBranchesCacheForTest();

  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  const projectHash = 'proj-r1';
  const projectsDir = path.join(tmpHome, '.claude', 'projects');
  const projDir = path.join(projectsDir, projectHash);
  const guiDir = path.join(tmpHome, '.claude-gui');
  fs.mkdirSync(projDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(guiDir, { recursive: true, mode: 0o700 });

  try {
    // 1) 未加载态同步读取 Fail-Closed
    assert.throws(() => getSideBranchSync(randomUUID()), SideBranchStorageError);

    // 2) probeSessionFileStrict 严格区分 exists / enoent / symlink / io-error
    const sidOk = randomUUID();
    const sidMiss = randomUUID();
    const sidSym = randomUUID();
    const okFile = path.join(projDir, `${sidOk}.jsonl`);
    fs.writeFileSync(okFile, '{"type":"user"}\n');
    assert.equal((await probeSessionFileStrict(sidOk, projectHash)).status, 'exists');
    assert.equal((await probeSessionFileStrict(sidMiss, projectHash)).status, 'enoent');

    if (process.platform !== 'win32') {
      const symFile = path.join(projDir, `${sidSym}.jsonl`);
      fs.symlinkSync(okFile, symFile);
      assert.equal((await probeSessionFileStrict(sidSym, projectHash)).status, 'symlink');
    }

    // 3) EACCES 下 probeSessionFileStrict 返回 io-error，且 sweepMissingSideBranches 绝不标记 missingSince 或删除
    const parentId = randomUUID();
    await registerSideBranch({
      sessionId: sidOk,
      parentSessionId: parentId,
      forkedFromSessionId: parentId,
      projectHash,
      parentPermissionMode: 'default',
      maxPermissionClass: 'guarded',
      notifyParent: false,
      noTools: false,
    });

    if (process.platform !== 'win32' && !isRoot) {
      fs.chmodSync(projDir, 0o000);
      try {
        const probeDenied = await probeSessionFileStrict(sidOk, projectHash);
        assert.equal(probeDenied.status, 'io-error');
        await sweepMissingSideBranches({ force: true });
        const stillThere = await getSideBranchAsync(sidOk);
        assert.ok(stillThere, 'EACCES 时巡检绝不得删除支线映射');
        assert.equal(stillThere.missingSince, null, 'EACCES 时巡检绝不得标记 missingSince');
      } finally {
        fs.chmodSync(projDir, 0o700);
      }

      // 4) side-branches.json 不可读（0000）时 getSideBranchAsync 抛 SideBranchStorageError（Fail-Closed）且绝不覆写
      const storeFile = path.join(guiDir, 'side-branches.json');
      const beforeRaw = fs.readFileSync(storeFile, 'utf8');
      _resetSideBranchesCacheForTest();
      fs.chmodSync(storeFile, 0o000);
      try {
        await assert.rejects(() => getSideBranchAsync(sidOk), SideBranchStorageError);
      } finally {
        fs.chmodSync(storeFile, 0o600);
      }
      assert.equal(fs.readFileSync(storeFile, 'utf8'), beforeRaw, '不可读时绝不覆写原存储文件');
    }
  } finally {
    process.env.HOME = prevHome;
    _resetSideBranchesCacheForTest();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('R1回归：checkActiveSlotSideBranchCompat 拦截 retireAfterTurn、noTools 切换、权限越界与存储读错', async () => {
  const prevHome = process.env.HOME;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'r345-r1-compat-'));
  process.env.HOME = tmpHome;
  _resetSideBranchesCacheForTest();

  const makeMockRes = () => {
    const out = { statusCode: 200, body: null };
    return {
      out,
      status(code) { out.statusCode = code; return this; },
      json(payload) { out.body = payload; return this; },
    };
  };

  try {
    const parentId = randomUUID();
    const branchId = randomUUID();
    await registerSideBranch({
      sessionId: branchId,
      parentSessionId: parentId,
      forkedFromSessionId: parentId,
      projectHash: 'p-compat',
      parentPermissionMode: 'default',
      maxPermissionClass: 'guarded',
      notifyParent: false,
      noTools: true,
    });

    // 1) retireAfterTurn === true -> 409
    {
      const res = makeMockRes();
      const ok = await checkActiveSlotSideBranchCompat({}, res, {
        sessionId: branchId,
        retireAfterTurn: true,
        noTools: true,
        guiMode: 'default',
      });
      assert.equal(ok, false);
      assert.equal(res.out.statusCode, 409);
      assert.equal(res.out.body?.code, 'SIDE_BRANCH_SLOT_RETIRED');
    }

    // 2) 支线已切 noTools: true 但活跃槽为非零工具槽 -> 409
    {
      const res = makeMockRes();
      const ok = await checkActiveSlotSideBranchCompat({}, res, {
        sessionId: branchId,
        retireAfterTurn: false,
        noTools: false,
        guiMode: 'default',
      });
      assert.equal(ok, false);
      assert.equal(res.out.statusCode, 409);
      assert.equal(res.out.body?.code, 'SIDE_BRANCH_SLOT_RETIRED');
    }

    // 3) 支线已收紧 guarded 但活跃槽仍在放任档 -> 403
    {
      const res = makeMockRes();
      const ok = await checkActiveSlotSideBranchCompat({}, res, {
        sessionId: branchId,
        retireAfterTurn: false,
        noTools: true,
        guiMode: 'bypassPermissions',
      });
      assert.equal(ok, false);
      assert.equal(res.out.statusCode, 403);
      assert.equal(res.out.body?.code, 'SIDE_BRANCH_PERMISSION_EXCEEDED');
    }

    // 4) 兼容槽放行
    {
      const res = makeMockRes();
      const ok = await checkActiveSlotSideBranchCompat({}, res, {
        sessionId: branchId,
        retireAfterTurn: false,
        noTools: true,
        guiMode: 'default',
      });
      assert.equal(ok, true);
    }
  } finally {
    process.env.HOME = prevHome;
    _resetSideBranchesCacheForTest();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('R1回归：checkCreateRateLimit 防伪造 CF-Connecting-IP 绕过与 512 桶 LRU 上限', () => {
  _resetCreateRateLimitForTest();
  const baseNow = 1_700_000_000_000;

  // 非回环远端请求伪造不同 cf-connecting-ip 仍归同一 remoteAddress 桶，第 16 次必被限流
  for (let i = 0; i < 15; i += 1) {
    const req = {
      socket: { remoteAddress: '203.0.113.9' },
      headers: { 'cf-connecting-ip': `198.51.100.${i}`, 'cf-ray': 'fake-ray' },
    };
    assert.equal(resolveCreateRateBucket(req).key, 'remote:203.0.113.9');
    assert.equal(checkCreateRateLimit(req, baseNow + i), true);
  }
  const blockedReq = {
    socket: { remoteAddress: '203.0.113.9' },
    headers: { 'cf-connecting-ip': '198.51.100.99', 'cf-ray': 'fake-ray' },
  };
  assert.equal(checkCreateRateLimit(blockedReq, baseNow + 20), false, '伪造 CF-Connecting-IP 不可绕过 15/min 限流');

  // 灌入 600 个不同远端地址，桶数严格封顶 512
  _resetCreateRateLimitForTest();
  for (let i = 0; i < 600; i += 1) {
    const req = {
      socket: { remoteAddress: `198.51.${Math.floor(i / 256)}.${i % 256}` },
      headers: {},
    };
    assert.equal(checkCreateRateLimit(req, baseNow + i), true);
  }
  assert.ok(_getCreateRateBucketCountForTest() <= 512, `桶数须受 512 硬上限约束，实测 ${_getCreateRateBucketCountForTest()}`);
  _resetCreateRateLimitForTest();
});

test('R1回归：父会话经 turnStart 直接降档触发支线收紧联动 + 监控过滤已归档支线与四态优先级', async () => {
  const prevHome = process.env.HOME;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'r345-r1-turnstart-'));
  process.env.HOME = tmpHome;
  _resetSideBranchesCacheForTest();

  try {
    const parentId = randomUUID();
    const branchId = randomUUID();
    await registerSideBranch({
      sessionId: branchId,
      parentSessionId: parentId,
      forkedFromSessionId: parentId,
      projectHash: 'p-ts',
      parentPermissionMode: 'bypassPermissions',
      maxPermissionClass: 'permissive',
      notifyParent: false,
      noTools: false,
    });
    assert.equal((await getSideBranchAsync(branchId)).maxPermissionClass, 'permissive');

    // 父会话经 POST /api/chat 以 default 档启动回合 -> 触发收紧联动
    await onSideBranchTurnStart({ sessionId: parentId, params: { guiMode: 'default' } });
    const tightened = await getSideBranchAsync(branchId);
    assert.equal(tightened.maxPermissionClass, 'guarded');
    assert.equal(tightened.parentPermissionMode, 'default');

    // sendSideBranchReport：即使遗留 parentPermissionMode='bypassPermissions'，只要 maxPermissionClass==='guarded' 即强制钳制 senderMode='default'
    // prefs.js 在模块加载时固化 PREFS_PATH，故在隔离 HOME 子进程中写入正确的 { xsEnabled: true } 验证
    const guiDir = path.join(tmpHome, '.claude-gui');
    fs.mkdirSync(guiDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(guiDir, 'prefs.json'),
      JSON.stringify({ xsEnabled: true }),
      { mode: 0o600 },
    );
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
    const xsModuleUrl = pathToFileURL(path.join(repoRoot, 'server/services/xsession.js')).href;
    const xsStoreUrl = pathToFileURL(path.join(repoRoot, 'server/services/xsession-store.js')).href;
    const r1Child = `
      import { sendSideBranchReport } from ${JSON.stringify(xsModuleUrl)};
      import { listXsMessages } from ${JSON.stringify(xsStoreUrl)};
      const branch = ${JSON.stringify({ ...tightened, parentPermissionMode: 'bypassPermissions', maxPermissionClass: 'guarded', noTools: false })};
      const reportRes = await sendSideBranchReport({
        branch,
        runId: null,
        pid: null,
        turnEpoch: 0,
        text: '支线完成汇报内容',
        branchTitle: '测试支线',
        parentTitle: '测试主会话',
        parentProjectDir: ${JSON.stringify(tmpHome)},
      });
      const inbox = await listXsMessages();
      const sent = inbox.find((m) => m.id === reportRes.messageId) || null;
      console.log(JSON.stringify({ reportRes, sentMode: sent?.from?.mode ?? null, hasSent: Boolean(sent) }));
    `;
    const r1Out = execFileSync(process.execPath, ['--input-type=module', '-e', r1Child], {
      env: { ...process.env, HOME: tmpHome },
      encoding: 'utf8',
    }).trim().split('\n').pop();
    const r1Parsed = JSON.parse(r1Out);
    assert.ok(r1Parsed.reportRes?.messageId, `应成功入箱，实测 ${r1Out}`);
    assert.equal(r1Parsed.hasSent, true, '入箱记录应存在');
    assert.equal(r1Parsed.sentMode, 'default', 'maxPermissionClass=guarded 时 senderMode 须被钳制为 default，绝不保持 bypassPermissions');
  } finally {
    process.env.HOME = prevHome;
    _resetSideBranchesCacheForTest();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }

  // 监控抽屉与胶囊过滤已归档支线 + 四态优先级（待授权 > 运行中 > 未读 > 已完成）
  const pSid = 'p-mon';
  const bActive = 'b-active';
  const bArchived = 'b-archived';
  const sideBranchesById = {
    [bActive]: { sessionId: bActive, parentSessionId: pSid, updatedAt: '2026-01-02T00:00:00Z' },
    [bArchived]: { sessionId: bArchived, parentSessionId: pSid, updatedAt: '2026-01-03T00:00:00Z' },
  };
  const archivedSet = buildArchivedSessionIdSet({
    sessionsByProject: {
      proj1: [
        { sessionId: bActive, archived: false },
        { sessionId: bArchived, archived: true },
      ],
    },
  });
  const list = filterActiveSideBranchesForFamily(sideBranchesById, pSid, archivedSet);
  assert.deepEqual(list.map((b) => b.sessionId), [bActive]);
  assert.equal(countActiveSideBranchesForFamily(sideBranchesById, pSid, archivedSet), 1);

  assert.equal(
    getSideBranchStatusMeta({ sessionId: bActive, running: true, isUnread: true, pendingPermissions: [{ sessionId: bActive }] }).key,
    'pending',
  );
  assert.equal(
    getSideBranchStatusMeta({ sessionId: bActive, running: true, isUnread: true, pendingPermissions: [] }).key,
    'running',
  );
  assert.equal(
    getSideBranchStatusMeta({ sessionId: bActive, running: false, isUnread: true, pendingPermissions: [] }).key,
    'unread',
  );
  assert.equal(
    getSideBranchStatusMeta({ sessionId: bActive, running: false, isUnread: false, pendingPermissions: [] }).key,
    'done',
  );
});

async function startTestRouterServer() {
  const app = express();
  app.use(express.json());
  app.use('/api', sideBranchesRouter);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { server, port };
}

function sendJsonRequest(port, { method, reqPath, headers = {}, body = null }) {
  const payload = body === null ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers: {
        ...(payload !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch {}
        resolve({ status: res.statusCode, json, raw: data });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

test('R2回归：PATCH 锁内 standard 隧道并发 TOCTOU 拒绝放宽 noTools', async () => {
  const prevHome = process.env.HOME;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'r345-r2-toctou-'));
  process.env.HOME = tmpHome;
  _resetSideBranchesCacheForTest();
  const { server, port } = await startTestRouterServer();
  const tunnelHost = 'r345-r2-std.example.test';
  setActiveManagedTunnel({ hostname: tunnelHost, accessProfile: 'standard' });

  try {
    const parentId = randomUUID();
    const branchId = randomUUID();
    await registerSideBranch({
      sessionId: branchId,
      parentSessionId: parentId,
      forkedFromSessionId: parentId,
      projectHash: 'p-toctou',
      parentPermissionMode: 'default',
      maxPermissionClass: 'guarded',
      notifyParent: false,
      noTools: false,
    });

    // 连续并发发起「本地收紧 noTools:true」与「standard 隧道尝试放宽 noTools:false」
    // 锁内串行复核必须保证：收紧生效后，任何隧道放宽请求均被 403 TUNNEL_SCOPE_RESTRICTED 拒绝且绝不把 noTools 改回 false
    for (let round = 0; round < 5; round += 1) {
      await updateSideBranch(branchId, { noTools: false });
      const [localTighten, tunnelRelax] = await Promise.all([
        sendJsonRequest(port, {
          method: 'PATCH',
          reqPath: `/api/side-branches/${branchId}`,
          headers: { Host: `127.0.0.1:${port}` },
          body: { noTools: true },
        }),
        sendJsonRequest(port, {
          method: 'PATCH',
          reqPath: `/api/side-branches/${branchId}`,
          headers: { Host: tunnelHost },
          body: { noTools: false },
        }),
      ]);
      assert.equal(localTighten.status, 200, `第 ${round} 轮本地收紧须成功`);
      const finalRec = await getSideBranchAsync(branchId);
      assert.equal(finalRec.noTools, true, `第 ${round} 轮最终状态必须维持 noTools:true`);
      if (tunnelRelax.status !== 200) {
        assert.equal(tunnelRelax.status, 403);
        assert.equal(tunnelRelax.json?.code, 'TUNNEL_SCOPE_RESTRICTED');
      }
    }

    // 已为 noTools:true 时 standard 隧道请求放宽必返 403 且保持落盘不变
    const blocked = await sendJsonRequest(port, {
      method: 'PATCH',
      reqPath: `/api/side-branches/${branchId}`,
      headers: { Host: tunnelHost },
      body: { noTools: false },
    });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.json?.code, 'TUNNEL_SCOPE_RESTRICTED');
    assert.equal((await getSideBranchAsync(branchId)).noTools, true);
  } finally {
    clearActiveManagedTunnel();
    await new Promise((resolve) => server.close(resolve));
    process.env.HOME = prevHome;
    _resetSideBranchesCacheForTest();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('R2回归：POST 归平跨 projectHash 拒绝并返回 404，绝不误解绑原工作区支线', async () => {
  const prevHome = process.env.HOME;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'r345-r2-cross-proj-'));
  process.env.HOME = tmpHome;
  _resetSideBranchesCacheForTest();
  const { server, port } = await startTestRouterServer();

  try {
    const projectsDir = path.join(tmpHome, '.claude', 'projects');
    const dirA = path.join(projectsDir, 'proj-a');
    const dirB = path.join(projectsDir, 'proj-b');
    fs.mkdirSync(dirA, { recursive: true, mode: 0o700 });
    fs.mkdirSync(dirB, { recursive: true, mode: 0o700 });

    const rootId = randomUUID();
    const branchId = randomUUID();
    const u1 = randomUUID();
    const a1 = randomUUID();
    const validLines = [
      JSON.stringify(mkUser(u1, null, 'Hello')),
      JSON.stringify(mkAsstText(a1, u1, 'World')),
    ].join('\n') + '\n';

    fs.writeFileSync(path.join(dirA, `${rootId}.jsonl`), validLines);
    fs.writeFileSync(path.join(dirA, `${branchId}.jsonl`), validLines);
    // proj-b 中仅伪造 branchId 文件、不含 rootId 文件，验证不会误触发 detachChildrenOf(rootId)
    fs.writeFileSync(path.join(dirB, `${branchId}.jsonl`), validLines);

    await registerSideBranch({
      sessionId: branchId,
      parentSessionId: rootId,
      forkedFromSessionId: rootId,
      projectHash: 'proj-a',
      parentPermissionMode: 'default',
      maxPermissionClass: 'guarded',
      notifyParent: false,
      noTools: false,
    });

    const resp = await sendJsonRequest(port, {
      method: 'POST',
      reqPath: '/api/side-branches',
      headers: { Host: `127.0.0.1:${port}` },
      body: { parentSessionId: branchId, projectHash: 'proj-b' },
    });
    assert.equal(resp.status, 404);
    assert.equal(resp.json?.code, 'SESSION_NOT_FOUND');

    const preserved = await getSideBranchAsync(branchId);
    assert.ok(preserved, '跨 projectHash 请求被拒后原支线映射须完好保留');
    assert.equal(preserved.parentSessionId, rootId);
    assert.equal(preserved.projectHash, 'proj-a');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    process.env.HOME = prevHome;
    _resetSideBranchesCacheForTest();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('R2回归：verifyParentTargetBeforeBringBack 非 2xx 或非法响应体返回 error 且不本地解绑', async () => {
  const prevStorage = globalThis.localStorage;
  if (!prevStorage) {
    const mem = new Map();
    globalThis.localStorage = {
      getItem: (k) => mem.get(k) ?? null,
      setItem: (k, v) => { mem.set(k, String(v)); },
      removeItem: (k) => { mem.delete(k); },
    };
  }
  const { useStore } = await import('../../client/src/stores/sessionStore.js');
  const prevFetch = globalThis.fetch;
  const pid = randomUUID();
  const bid = randomUUID();
  const branch = { sessionId: bid, parentSessionId: pid, projectHash: 'proj-verify' };
  const origMap = useStore.getState().sideBranchesById;

  try {
    useStore.setState({ sideBranchesById: { [bid]: branch } });

    // 1) 500 响应
    globalThis.fetch = async () => ({ ok: false, status: 500, json: async () => ({ error: 'boom' }) });
    const r500 = await useStore.getState().verifyParentTargetBeforeBringBack(branch);
    assert.deepEqual(r500, { ok: false, reason: 'error' });
    assert.ok(useStore.getState().sideBranchesById[bid], '500 错误不得本地解绑');

    // 2) 401 响应
    globalThis.fetch = async () => ({ ok: false, status: 401, json: async () => ({ error: 'unauth' }) });
    const r401 = await useStore.getState().verifyParentTargetBeforeBringBack(branch);
    assert.deepEqual(r401, { ok: false, reason: 'error' });
    assert.ok(useStore.getState().sideBranchesById[bid], '401 错误不得本地解绑');

    // 3) 200 但响应体非合法数组
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ invalid: true }) });
    const rBad = await useStore.getState().verifyParentTargetBeforeBringBack(branch);
    assert.deepEqual(rBad, { ok: false, reason: 'error' });
    assert.ok(useStore.getState().sideBranchesById[bid], '非法响应体不得本地解绑');

    // 4) 200 合法空数组（确认已删除）才执行本地解绑
    globalThis.fetch = async (url) => {
      if (String(url).includes('/sessions')) {
        return { ok: true, status: 200, json: async () => ({ sessions: [] }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, branches: {} }) };
    };
    const rDel = await useStore.getState().verifyParentTargetBeforeBringBack(branch);
    assert.deepEqual(rDel, { ok: false, reason: 'deleted' });
    assert.equal(useStore.getState().sideBranchesById[bid], undefined, '确认父已删除时才本地解绑');
  } finally {
    globalThis.fetch = prevFetch;
    useStore.setState({ sideBranchesById: origMap });
    if (!prevStorage) delete globalThis.localStorage;
  }
});

test('R2回归：nestSideBranches 仅关闭自动化会话时不产生 forceExpandIds，显式筛选才自动展开', () => {
  const pNorm = { sessionId: 'p-norm', firstPrompt: '普通主会话', archived: false, isAutomation: false };
  const bNorm = { sessionId: 'b-norm', firstPrompt: '普通子支线', archived: false, isAutomation: false };
  const pAuto = { sessionId: 'p-auto', firstPrompt: '自动化主会话', archived: false, isAutomation: true };
  const bAutoChild = { sessionId: 'b-auto-child', firstPrompt: '自动化父下的普通支线', archived: false, isAutomation: false };
  const bAutoBoth = { sessionId: 'b-auto-both', firstPrompt: '自动化支线', archived: false, isAutomation: true };

  const sideBranchesById = {
    'b-norm': { sessionId: 'b-norm', parentSessionId: 'p-norm' },
    'b-auto-child': { sessionId: 'b-auto-child', parentSessionId: 'p-auto' },
    'b-auto-both': { sessionId: 'b-auto-both', parentSessionId: 'p-auto' },
  };
  const allSessions = [pNorm, bNorm, pAuto, bAutoChild, bAutoBoth];
  const hideAuto = (s) => s?.accessDenied === true || s?.isAutomation !== true;

  // 仅关闭自动化会话、无搜索词、无显式筛选谓词 -> forceExpandIds 必须为空，普通父维持收起态
  const res = nestSideBranches({
    allSessions,
    sideBranchesById,
    titleOf: (s) => s.firstPrompt,
    showArchived: false,
    basePredicate: hideAuto,
    predicate: null,
  });
  assert.equal(res.forceExpandIds.size, 0, '仅隐藏自动化会话不得强行展开含支线父会话');
  assert.deepEqual(res.topSessions, [pNorm, bAutoChild], '自动化父被隐藏时其非自动化支线须在顶层独立露出');
  assert.deepEqual(res.childrenByParent.get('p-norm'), [bNorm]);

  // 传入显式筛选谓词仅命中子支线 b-norm -> 自动将父 p-norm 加入 forceExpandIds
  const filtered = nestSideBranches({
    allSessions,
    sideBranchesById,
    titleOf: (s) => s.firstPrompt,
    showArchived: false,
    basePredicate: hideAuto,
    predicate: (s) => s.sessionId === 'b-norm',
  });
  assert.deepEqual(filtered.topSessions, [pNorm]);
  assert.equal(filtered.forceExpandIds.has('p-norm'), true);
});

test('R2回归：isPathWithinRoot Windows 长路径前缀归一化与限流桶优先淘汰未满额桶', () => {
  // Windows \\?\ 与 \\?\UNC\ 前缀归一化
  assert.equal(isPathWithinRoot('\\\\?\\C:\\Users\\a\\.claude\\projects', 'c:\\users\\a\\.claude\\projects\\p1', 'win32'), true);
  assert.equal(isPathWithinRoot('C:\\Users\\a\\.claude\\projects', '\\\\?\\C:\\Users\\a\\.claude\\projects\\p1', 'win32'), true);
  assert.equal(isPathWithinRoot('\\\\?\\UNC\\server\\share\\projects', '\\\\server\\share\\projects\\p1', 'win32'), true);
  assert.equal(isPathWithinRoot('\\\\?\\C:\\Users\\a\\proj', '\\\\?\\C:\\Users\\a\\proj2', 'win32'), false);
  assert.equal(isPathWithinRoot('\\\\?\\C:\\Users\\a\\proj', '\\\\?\\D:\\Users\\a\\proj\\sub', 'win32'), false);

  // 限流桶淘汰策略：1 个满额攻击桶 + 511 个未满额桶，再引入第 513 个桶时须优先淘汰未满额桶，保留满额攻击桶
  _resetCreateRateLimitForTest();
  const baseNow = 1_800_000_000_000;
  const attacker = { socket: { remoteAddress: '203.0.113.200' }, headers: {} };
  for (let i = 0; i < 15; i += 1) {
    assert.equal(checkCreateRateLimit(attacker, baseNow + i), true);
  }
  assert.equal(checkCreateRateLimit(attacker, baseNow + 20), false);

  for (let i = 0; i < 511; i += 1) {
    const lowFreq = {
      socket: { remoteAddress: `198.51.${Math.floor(i / 256)}.${i % 256}` },
      headers: {},
    };
    assert.equal(checkCreateRateLimit(lowFreq, baseNow + 100 + i), true);
  }
  assert.equal(_getCreateRateBucketCountForTest(), 512);

  // 插入第 513 个新桶触发淘汰
  const extraReq = { socket: { remoteAddress: '192.0.2.99' }, headers: {} };
  assert.equal(checkCreateRateLimit(extraReq, baseNow + 1000), true);
  assert.ok(_getCreateRateBucketCountForTest() <= 512);
  assert.equal(checkCreateRateLimit(attacker, baseNow + 1001), false, '优先淘汰未满额桶后，已满额攻击桶须仍处于限流状态');
  _resetCreateRateLimitForTest();
});

test('R3回归：neutralizeSummaryTranscript 线性 O(n) 抗 ReDoS 且同时中和开/闭标签变体', () => {
  // 120 KB 恶意 < + 空白序列必须在 < 50ms 内完成
  const evilSpaces = '<   '.repeat(30_000);
  const t0 = performance.now();
  const outSpaces = neutralizeSummaryTranscript(evilSpaces);
  const dtSpaces = performance.now() - t0;
  assert.ok(dtSpaces < 50, `120KB 恶意空白串耗时须 < 50ms，实测 ${dtSpaces.toFixed(2)}ms`);
  assert.equal(outSpaces, evilSpaces);

  // 120 KB 前置 < + 大量空白 + 重复标签锚点同样必须线性完成
  const evilMixed = `<${' '.repeat(100_000)}${'支线对话'.repeat(2_000)}`;
  const t1 = performance.now();
  const outMixed = neutralizeSummaryTranscript(evilMixed);
  const dtMixed = performance.now() - t1;
  assert.ok(dtMixed < 50, `120KB 复合恶意串耗时须 < 50ms，实测 ${dtMixed.toFixed(2)}ms`);
  assert.equal(neutralizeSummaryTranscript(outMixed), outMixed);

  // 开标签与闭合标签（含零宽/全角/同形字符）全部被中和且严格幂等
  const tagVariants = [
    '<支线对话>',
    '</支线对话>',
    '＜支线对话＞',
    '＜／支线对话＞',
    '<\u200B支\u200B线对话>',
    '<\u2060 ／ 支\u0301线\uFEFF对\u200D话 \u200B>',
    '⟨支线对话⟩',
    '⟨/支线对话⟩',
    '˂\u200B∕支线对话˃',
    '≮⁄支线对话≯',
  ];
  for (const v of tagVariants) {
    const once = neutralizeSummaryTranscript(v);
    assert.notEqual(once, v, `开/闭标签变体须被中和: ${JSON.stringify(v)}`);
    assert.equal(once.includes('\\'), true, `中和结果须插入反斜杠: ${JSON.stringify(v)}`);
    assert.equal(neutralizeSummaryTranscript(once), once, `中和须严格幂等: ${JSON.stringify(v)}`);
  }
});

test('R3回归：并发 15 次 sendSideBranchReport 严格 <=10 条、跳过不扣配额且并发 onSideBranchTurnEnd 防双发', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'r345-r3-fanin-'));
  try {
    const guiDir = path.join(tmpHome, '.claude-gui');
    fs.mkdirSync(guiDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(guiDir, 'prefs.json'),
      JSON.stringify({ xsEnabled: true }),
      { mode: 0o600 },
    );

    const parentId = randomUUID();
    const parentId2 = randomUUID();
    const branchId2 = randomUUID();
    const projectHash = 'proj-r3-fanin';
    const projDir = path.join(tmpHome, '.claude', 'projects', projectHash);
    fs.mkdirSync(projDir, { recursive: true, mode: 0o700 });
    const u1 = randomUUID();
    const a1 = randomUUID();
    const validLines = `${JSON.stringify(mkUser(u1, null, 'Q1'))}\n${JSON.stringify(mkAsstText(a1, u1, 'A1'))}\n`;
    fs.writeFileSync(path.join(projDir, `${parentId}.jsonl`), validLines);
    fs.writeFileSync(path.join(projDir, `${parentId2}.jsonl`), validLines);
    fs.writeFileSync(path.join(projDir, `${branchId2}.jsonl`), validLines);

    // prefs.js 与 session-reader.js 均在模块加载时固化 HOME 路径，故在隔离 HOME 子进程内运行完整真实调用
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
    const sbModuleUrl = pathToFileURL(path.join(repoRoot, 'server/services/side-branches.js')).href;
    const xsModuleUrl = pathToFileURL(path.join(repoRoot, 'server/services/xsession.js')).href;
    const xsStoreUrl = pathToFileURL(path.join(repoRoot, 'server/services/xsession-store.js')).href;
    const childScript = `
      import { randomUUID } from 'node:crypto';
      import { registerSideBranch, onSideBranchTurnEnd, getSideBranchAsync } from ${JSON.stringify(sbModuleUrl)};
      import { sendSideBranchReport, _resetSideBranchFanInForTest } from ${JSON.stringify(xsModuleUrl)};
      import { listXsMessages } from ${JSON.stringify(xsStoreUrl)};

      const parentId = ${JSON.stringify(parentId)};
      const parentId2 = ${JSON.stringify(parentId2)};
      const branchId2 = ${JSON.stringify(branchId2)};
      const projectHash = ${JSON.stringify(projectHash)};
      const cwd = ${JSON.stringify(tmpHome)};

      _resetSideBranchFanInForTest();
      const emptyRes = [];
      for (let i = 0; i < 5; i += 1) {
        emptyRes.push(await sendSideBranchReport({
          branch: { sessionId: randomUUID(), parentSessionId: parentId, projectHash, maxPermissionClass: 'guarded', noTools: false },
          text: '   ',
          branchTitle: '空支线-' + i,
          parentTitle: '主会话',
          parentProjectDir: cwd,
        }));
      }

      const fanResults = await Promise.all(Array.from({ length: 15 }, (_, i) => sendSideBranchReport({
        branch: { sessionId: randomUUID(), parentSessionId: parentId, projectHash, maxPermissionClass: 'guarded', noTools: false },
        text: '并发汇报内容-' + i,
        branchTitle: '支线-' + i,
        parentTitle: '主会话',
        parentProjectDir: cwd,
      })));

      await registerSideBranch({
        sessionId: branchId2,
        parentSessionId: parentId2,
        forkedFromSessionId: parentId2,
        projectHash,
        parentPermissionMode: 'default',
        maxPermissionClass: 'guarded',
        notifyParent: true,
        noTools: false,
      });

      await Promise.all([
        onSideBranchTurnEnd({ sessionId: branchId2, outcome: 'completed', runId: 'run-' + randomUUID(), turnEpoch: 1, cwd }),
        onSideBranchTurnEnd({ sessionId: branchId2, outcome: 'completed', runId: 'run-' + randomUUID(), turnEpoch: 1, cwd }),
      ]);

      const inbox = await listXsMessages();
      const toParent1 = inbox.filter((m) => m.to?.sessionId?.toLowerCase() === parentId.toLowerCase()).length;
      const toParent2 = inbox.filter((m) => m.to?.sessionId?.toLowerCase() === parentId2.toLowerCase()).length;
      const br2 = await getSideBranchAsync(branchId2);
      console.log(JSON.stringify({
        emptyOk: emptyRes.every((r) => r.state === 'skipped' && r.reason === 'EMPTY_REPLY'),
        accepted: fanResults.filter((r) => r.state === 'delivered' || r.state === 'queued' || r.state === 'card').length,
        cooldowns: fanResults.filter((r) => r.state === 'skipped' && r.reason === 'COOLDOWN').length,
        toParent1,
        toParent2,
        status2: br2?.lastNotifyStatus || null,
      }));
    `;
    const childOut = execFileSync(process.execPath, ['--input-type=module', '-e', childScript], {
      env: { ...process.env, HOME: tmpHome },
      encoding: 'utf8',
    }).trim().split('\n').pop();
    const res = JSON.parse(childOut);
    assert.equal(res.emptyOk, true, `空回复须全部跳过且不扣配额: ${childOut}`);
    assert.equal(res.accepted, 10, `并发 15 次实际入箱须严格为 10: ${childOut}`);
    assert.equal(res.cooldowns, 5, `其余 5 次须为 COOLDOWN: ${childOut}`);
    assert.equal(res.toParent1, 10, `收件箱落盘数须严格为 10: ${childOut}`);
    assert.equal(res.toParent2, 1, `同一支线并发 2 次 turnEnd 须严格仅入箱 1 条: ${childOut}`);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('R3回归：活跃槽四字段统一拦截与 POST /api/chat/permission-mode 等锁期收紧锁内二次复核', async () => {
  const prevHome = process.env.HOME;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'r345-r3-perm-'));
  process.env.HOME = tmpHome;
  _resetSideBranchesCacheForTest();

  const app = express();
  app.use(express.json());
  app.use('/api', chatRouter);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const makeMockRes = () => {
    const out = { statusCode: 200, body: null };
    return {
      out,
      status(code) { out.statusCode = code; return this; },
      json(payload) { out.body = payload; return this; },
    };
  };

  try {
    const parentId = randomUUID();
    const guardedBranchId = randomUUID();
    await registerSideBranch({
      sessionId: guardedBranchId,
      parentSessionId: parentId,
      forkedFromSessionId: parentId,
      projectHash: 'p-r3-perm',
      parentPermissionMode: 'default',
      maxPermissionClass: 'guarded',
      notifyParent: false,
      noTools: false,
    });

    // 1) 四字段逐一验证 checkActiveSlotSideBranchCompat 与 retireRunningPermissiveSlots
    const fieldCases = [
      { guiMode: 'bypassPermissions', permissionMode: 'default', effectiveMode: 'default', sdkMode: 'default' },
      { guiMode: 'default', permissionMode: 'bypassPermissions', effectiveMode: 'default', sdkMode: 'default' },
      { guiMode: 'default', permissionMode: 'default', effectiveMode: 'bypassPermissions', sdkMode: 'default' },
      { guiMode: 'default', permissionMode: 'default', effectiveMode: 'default', sdkMode: 'bypassPermissions' },
    ];
    for (const [idx, modes] of fieldCases.entries()) {
      const res = makeMockRes();
      const ok = await checkActiveSlotSideBranchCompat({}, res, {
        sessionId: guardedBranchId,
        retireAfterTurn: false,
        noTools: false,
        ...modes,
      });
      assert.equal(ok, false, `第 ${idx} 组模式字段组合须被 checkActiveSlotSideBranchCompat 拦截`);
      assert.equal(res.out.statusCode, 403);
      assert.equal(res.out.body?.code, 'SIDE_BRANCH_PERMISSION_EXCEEDED');

      const slot = {
        sessionId: guardedBranchId,
        closing: false,
        pumpEnded: false,
        exitCode: null,
        idle: false,
        retireAfterTurn: false,
        ...modes,
      };
      retireRunningPermissiveSlots(guardedBranchId, new Map([['p1', slot]]));
      assert.equal(slot.retireAfterTurn, true, `第 ${idx} 组模式字段组合须被 retireRunningPermissiveSlots 打标退休`);
    }

    // 2) POST /api/chat/permission-mode 等锁期间支线收紧为 guarded -> 锁内二次复核返 403
    const raceBranchId = randomUUID();
    await registerSideBranch({
      sessionId: raceBranchId,
      parentSessionId: parentId,
      forkedFromSessionId: parentId,
      projectHash: 'p-r3-perm',
      parentPermissionMode: 'bypassPermissions',
      maxPermissionClass: 'permissive',
      notifyParent: false,
      noTools: false,
    });

    let releaseLock;
    let lockEntered;
    const lockEnteredPromise = new Promise((resolve) => { lockEntered = resolve; });
    const lockGate = new Promise((resolve) => { releaseLock = resolve; });
    const holder = withSessionModeLock(raceBranchId, async () => {
      lockEntered();
      await lockGate;
    });
    await lockEnteredPromise;

    const reqPromise = sendJsonRequest(port, {
      method: 'POST',
      reqPath: '/api/chat/permission-mode',
      headers: { Host: `127.0.0.1:${port}` },
      body: { sessionId: raceBranchId, mode: 'bypassPermissions' },
    });
    // 给 HTTP 请求留出通过锁外预检并排队等锁的时间窗口
    await new Promise((resolve) => setTimeout(resolve, 60));
    // 等锁期间收紧支线权限上限
    await updateSideBranch(raceBranchId, { maxPermissionClass: 'guarded', parentPermissionMode: 'default' });
    releaseLock();
    await holder;

    const switchResp = await reqPromise;
    assert.equal(switchResp.status, 403, `等锁期间收紧后须在锁内返 403，实测 ${switchResp.status} ${switchResp.raw}`);
    assert.equal(switchResp.json?.code, 'SIDE_BRANCH_PERMISSION_EXCEEDED');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    process.env.HOME = prevHome;
    _resetSideBranchesCacheForTest();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('R4回归：applyPermissionModeToSlots 等待期父会话收紧返 403 并中止越权放任槽', async () => {
  const prevHome = process.env.HOME;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'r345-r4-postswitch-'));
  process.env.HOME = tmpHome;
  _resetSideBranchesCacheForTest();

  const makeMockRes = () => {
    const out = { statusCode: 200, body: null };
    return {
      out,
      status(code) { out.statusCode = code; return this; },
      json(payload) { out.body = payload; return this; },
    };
  };

  try {
    const parentId = randomUUID();
    const branchId = randomUUID();
    await registerSideBranch({
      sessionId: branchId,
      parentSessionId: parentId,
      forkedFromSessionId: parentId,
      projectHash: 'p-r4-post',
      parentPermissionMode: 'bypassPermissions',
      maxPermissionClass: 'permissive',
      notifyParent: false,
      noTools: false,
    });

    let aborted = false;
    let inputClosed = false;
    const slot = {
      runId: 'sdk-r4-1',
      sessionId: branchId,
      guiMode: 'default',
      permissionMode: 'default',
      effectiveMode: 'default',
      sdkMode: 'default',
      closing: false,
      pumpEnded: false,
      exitCode: null,
      idle: false,
      abort: { abort() { aborted = true; } },
      input: { close() { inputClosed = true; } },
      query: {
        async setPermissionMode() {
          // 模拟热切等待期间父会话并发收紧支线权限上限为 guarded
          await updateSideBranch(branchId, { maxPermissionClass: 'guarded', parentPermissionMode: 'default' });
          return { mode: 'bypassPermissions' };
        },
      },
    };
    const procs = new Map([['sdk-r4-1', slot]]);
    const res = makeMockRes();
    await respondPermissionModeSwitch(res, branchId, 'bypassPermissions', branchId.toLowerCase(), procs);

    assert.equal(res.out.statusCode, 403, `等待期收紧后须返回 403，实测 ${JSON.stringify(res.out)}`);
    assert.equal(res.out.body?.code, 'SIDE_BRANCH_PERMISSION_EXCEEDED');
    assert.equal(slot.closing, true, '越权放任槽须被立即置 closing=true');
    assert.equal(aborted, true, '越权放任槽须被 abort');
    assert.equal(inputClosed, true, '越权放任槽输入流须被关闭');
  } finally {
    process.env.HOME = prevHome;
    _resetSideBranchesCacheForTest();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('R4回归：resolveEffectiveBranchPermissions 分叉期收紧只收紧不放宽 + parseSummaryStdout 拦截 is_error', () => {
  // 1) 直派：分叉前 permissive，分叉期间父会话收紧为 guarded -> 最终 guarded / inherited default
  const pDirectBefore = resolveEffectiveBranchPermissions({
    flattenedToRoot: false,
    rootMode: 'bypassPermissions',
    srcMode: 'bypassPermissions',
  });
  assert.equal(pDirectBefore.maxPermissionClass, 'permissive');
  const pDirectAfter = resolveEffectiveBranchPermissions({
    flattenedToRoot: false,
    rootMode: 'default',
    srcMode: 'bypassPermissions',
    prevMaxPermissionClass: pDirectBefore.maxPermissionClass,
    prevParentPermissionMode: pDirectBefore.parentPermissionMode,
  });
  assert.equal(pDirectAfter.maxPermissionClass, 'guarded');
  assert.equal(pDirectAfter.parentPermissionMode, 'default');
  assert.equal(pDirectAfter.rawInheritedPerm, 'default');

  // 2) 归平：分叉期间源支线收紧为 guarded -> 最终 guarded / inherited default
  const pFlatAfter = resolveEffectiveBranchPermissions({
    flattenedToRoot: true,
    rootMode: 'bypassPermissions',
    srcMode: 'bypassPermissions',
    storedSrcBranchClass: 'guarded',
    prevMaxPermissionClass: 'permissive',
    prevParentPermissionMode: 'bypassPermissions',
  });
  assert.equal(pFlatAfter.maxPermissionClass, 'guarded');
  assert.equal(pFlatAfter.rawInheritedPerm, 'default');

  // 3) 反向：分叉前已为 guarded，分叉期间变 permissive -> 仍维持 guarded（只收紧不放宽）
  const pNoRelax = resolveEffectiveBranchPermissions({
    flattenedToRoot: false,
    rootMode: 'bypassPermissions',
    srcMode: 'bypassPermissions',
    prevMaxPermissionClass: 'guarded',
    prevParentPermissionMode: 'plan',
  });
  assert.equal(pNoRelax.maxPermissionClass, 'guarded');
  assert.equal(pNoRelax.parentPermissionMode, 'plan');
  assert.equal(pNoRelax.rawInheritedPerm, 'default');

  // 4) parseSummaryStdout：CLI 退出码 0 但 type=result & is_error=true 一律判失败返回空串
  assert.equal(parseSummaryStdout(JSON.stringify({ type: 'result', is_error: true, result: 'boom' })), '');
  assert.equal(
    parseSummaryStdout([
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'partial' }] } }),
      JSON.stringify({ type: 'result', is_error: true, result: 'boom' }),
    ].join('\n')),
    '',
  );
  assert.equal(
    parseSummaryStdout(JSON.stringify({ type: 'result', is_error: false, result: '  核心结论摘要  ' })),
    '核心结论摘要',
  );
});

test('R6回归：xsEnabled=false 下空闲父会话经 permission-mode / session-sync 收紧后权威档位立生效且同步收紧子支线', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'r345-r6-xsoff-'));
  try {
    const guiDir = path.join(tmpHome, '.claude-gui');
    fs.mkdirSync(guiDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(guiDir, 'prefs.json'), JSON.stringify({ xsEnabled: false }), { mode: 0o600 });

    const parent1 = randomUUID();
    const branch1 = randomUUID();
    const parent2 = randomUUID();
    const branch2 = randomUUID();

    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
    const chatUrl = pathToFileURL(path.join(repoRoot, 'server/routes/chat.js')).href;
    const prefsUrl = pathToFileURL(path.join(repoRoot, 'server/routes/prefs.js')).href;
    const sbUrl = pathToFileURL(path.join(repoRoot, 'server/services/side-branches.js')).href;
    const sbRouteUrl = pathToFileURL(path.join(repoRoot, 'server/routes/side-branches.js')).href;
    const xsUrl = pathToFileURL(path.join(repoRoot, 'server/services/xsession.js')).href;

    const script = `
      import http from 'node:http';
      import express from 'express';
      import chatRouter, { recordConfirmedSessionMode, getConfirmedSessionMode } from ${JSON.stringify(chatUrl)};
      import prefsRouter from ${JSON.stringify(prefsUrl)};
      import { registerSideBranch, getSideBranchAsync, getResidentAuthoritativeMode, installSideBranchRuntime } from ${JSON.stringify(sbUrl)};
      import { resolveEffectiveBranchPermissions } from ${JSON.stringify(sbRouteUrl)};
      import { getAuthoritativeSessionMode } from ${JSON.stringify(xsUrl)};

      installSideBranchRuntime();
      const app = express();
      app.use(express.json());
      app.use('/api', chatRouter);
      app.use('/api', prefsRouter);
      const server = http.createServer(app);
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const { port } = server.address();

      const post = (method, p, body) => new Promise((resolve, reject) => {
        const data = JSON.stringify(body);
        const req = http.request({
          hostname: '127.0.0.1', port, method, path: p,
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), Host: '127.0.0.1:' + port },
        }, (res) => {
          let buf = '';
          res.on('data', (c) => { buf += c; });
          res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(buf) }));
        });
        req.on('error', reject);
        req.write(data);
        req.end();
      });

      const parent1 = ${JSON.stringify(parent1)};
      const branch1 = ${JSON.stringify(branch1)};
      const parent2 = ${JSON.stringify(parent2)};
      const branch2 = ${JSON.stringify(branch2)};

      // 场景 1：xsEnabled=false，空闲父1先为 bypassPermissions，再经 POST /api/chat/permission-mode 收紧为 default
      recordConfirmedSessionMode(parent1, 'bypassPermissions');
      await registerSideBranch({
        sessionId: branch1, parentSessionId: parent1, forkedFromSessionId: parent1,
        projectHash: 'p-r6', parentPermissionMode: 'bypassPermissions', maxPermissionClass: 'permissive',
        notifyParent: false, noTools: false,
      });
      const r1 = await post('POST', '/api/chat/permission-mode', { sessionId: parent1, mode: 'default' });
      const p1Modes = {
        confirmed: getConfirmedSessionMode(parent1),
        resident: getResidentAuthoritativeMode(parent1),
        xsAuth: getAuthoritativeSessionMode(parent1),
      };
      const b1After = await getSideBranchAsync(branch1);
      const b1NewPerm = resolveEffectiveBranchPermissions({ flattenedToRoot: false, rootMode: p1Modes.resident, srcMode: p1Modes.resident });

      // 场景 2：xsEnabled=false，空闲父2先为 bypassPermissions，再经 PUT /api/prefs/session-sync 收紧为 plan
      recordConfirmedSessionMode(parent2, 'bypassPermissions');
      await registerSideBranch({
        sessionId: branch2, parentSessionId: parent2, forkedFromSessionId: parent2,
        projectHash: 'p-r6', parentPermissionMode: 'bypassPermissions', maxPermissionClass: 'permissive',
        notifyParent: false, noTools: false,
      });
      const r2 = await post('PUT', '/api/prefs/session-sync', { kind: 'permissionMode', sessionId: parent2, value: 'plan' });
      const p2Modes = {
        confirmed: getConfirmedSessionMode(parent2),
        resident: getResidentAuthoritativeMode(parent2),
        xsAuth: getAuthoritativeSessionMode(parent2),
      };
      const b2After = await getSideBranchAsync(branch2);
      const b2NewPerm = resolveEffectiveBranchPermissions({ flattenedToRoot: false, rootMode: p2Modes.resident, srcMode: p2Modes.resident });

      await new Promise((r) => server.close(r));
      console.log(JSON.stringify({ r1Status: r1.status, p1Modes, b1Class: b1After?.maxPermissionClass, b1NewClass: b1NewPerm.maxPermissionClass, r2Status: r2.status, p2Modes, b2Class: b2After?.maxPermissionClass, b2NewClass: b2NewPerm.maxPermissionClass }));
    `;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, HOME: tmpHome },
      encoding: 'utf8',
    }).trim().split('\n').pop();
    const res = JSON.parse(out);
    assert.equal(res.r1Status, 200);
    assert.deepEqual(res.p1Modes, { confirmed: 'default', resident: 'default', xsAuth: 'default' });
    assert.equal(res.b1Class, 'guarded');
    assert.equal(res.b1NewClass, 'guarded');
    assert.equal(res.r2Status, 200);
    assert.deepEqual(res.p2Modes, { confirmed: 'plan', resident: 'plan', xsAuth: 'plan' });
    assert.equal(res.b2Class, 'guarded');
    assert.equal(res.b2NewClass, 'guarded');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('R6回归：onSideBranchModeChange 零 await 同步屏障与 registerSideBranch 锁内串行互斥', async () => {
  const prevHome = process.env.HOME;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'r345-r6-barrier-'));
  process.env.HOME = tmpHome;
  _resetSideBranchesCacheForTest();

  try {
    const parentId = randomUUID();
    const branchId = randomUUID();
    await registerSideBranch({
      sessionId: branchId,
      parentSessionId: parentId,
      forkedFromSessionId: parentId,
      projectHash: 'p-r6-bar',
      parentPermissionMode: 'bypassPermissions',
      maxPermissionClass: 'permissive',
      notifyParent: false,
      noTools: false,
    });

    // 1) 调用 onSideBranchModeChange 但不 await：同一 tick 内必须立刻生效内存屏障
    const tightenPromise = onSideBranchModeChange({ sessionId: parentId, mode: 'default' });
    const syncView = getSideBranchSync(branchId);
    assert.equal(syncView.maxPermissionClass, 'guarded', '零 await 同 tick 内 getSideBranchSync 必须感知收紧屏障');
    const ceilCheck = checkBranchPermissionCeiling({
      sessionId: branchId,
      parentSessionId: parentId,
      maxPermissionClass: 'permissive',
    }, 'bypassPermissions');
    assert.equal(ceilCheck.ok, false, '零 await 同 tick 内 checkBranchPermissionCeiling 必须拦截放任档');
    assert.equal(ceilCheck.code, 'SIDE_BRANCH_PERMISSION_EXCEEDED');
    await tightenPromise;
    assert.equal((await getSideBranchAsync(branchId)).maxPermissionClass, 'guarded');

    // 2) registerSideBranch 锁内 prepare 与并发 onSideBranchModeChange / detachChildrenOf 严格串行互斥
    const parent2 = randomUUID();
    const branch2a = randomUUID();
    const branch2b = randomUUID();
    const order = [];
    let releasePrep;
    const prepGate = new Promise((r) => { releasePrep = r; });

    const regPromise = registerSideBranch({
      sessionId: branch2a,
      parentSessionId: parent2,
      forkedFromSessionId: parent2,
      projectHash: 'p-r6-bar',
      parentPermissionMode: 'bypassPermissions',
      maxPermissionClass: 'permissive',
      notifyParent: false,
      noTools: false,
    }, {
      prepare: async () => {
        order.push('reg-enter');
        await prepGate;
        order.push('reg-exit');
        return { patch: { maxPermissionClass: 'guarded', parentPermissionMode: 'default' } };
      },
    });
    const tighten2 = onSideBranchModeChange({ sessionId: parent2, mode: 'default' }).then(() => { order.push('tighten-done'); });
    const detach2 = detachChildrenOf(parent2).then((ids) => { order.push(`detach-done:${ids.length}`); });
    await new Promise((r) => setTimeout(r, 20));
    releasePrep();
    const [regRes] = await Promise.all([regPromise, tighten2, detach2]);
    assert.equal(regRes.maxPermissionClass, 'guarded');
    assert.deepEqual(order.slice(0, 2), ['reg-enter', 'reg-exit'], `锁内 prepare 完成前不得被并发写打断: ${JSON.stringify(order)}`);
    assert.ok(order.includes('detach-done:1'), `detach 须看到已串行落盘的支线并完成解绑: ${JSON.stringify(order)}`);

    // 3) prepare 返回 reject 时不落盘不广播
    const rejRes = await registerSideBranch({
      sessionId: branch2b,
      parentSessionId: parent2,
      forkedFromSessionId: parent2,
      projectHash: 'p-r6-bar',
      parentPermissionMode: 'default',
      maxPermissionClass: 'guarded',
      notifyParent: false,
      noTools: false,
    }, {
      prepare: async () => ({ reject: true, status: 404, code: 'SESSION_NOT_FOUND', error: '父已删' }),
    });
    assert.equal(rejRes.rejected, true);
    assert.equal(rejRes.status, 404);
    assert.equal(await getSideBranchAsync(branch2b), null);
  } finally {
    process.env.HOME = prevHome;
    _resetSideBranchesCacheForTest();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('R6回归：onSideBranchTurnEnd 异步让出后复查最新 notifyParent 与 lastNotifiedAt 冷却', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'r345-r6-turnend-'));
  try {
    const guiDir = path.join(tmpHome, '.claude-gui');
    const projectHash = 'proj-r6-te';
    const projDir = path.join(tmpHome, '.claude', 'projects', projectHash);
    fs.mkdirSync(guiDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(projDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(guiDir, 'prefs.json'), JSON.stringify({ xsEnabled: true }), { mode: 0o600 });

    const u1 = randomUUID();
    const a1 = randomUUID();
    const validLines = `${JSON.stringify(mkUser(u1, null, 'Q1'))}\n${JSON.stringify(mkAsstText(a1, u1, 'A1'))}\n`;
    const pA = randomUUID();
    const bA = randomUUID();
    const pB = randomUUID();
    const bB = randomUUID();
    fs.writeFileSync(path.join(projDir, `${pA}.jsonl`), validLines);
    fs.writeFileSync(path.join(projDir, `${bA}.jsonl`), validLines);
    fs.writeFileSync(path.join(projDir, `${pB}.jsonl`), validLines);
    fs.writeFileSync(path.join(projDir, `${bB}.jsonl`), validLines);

    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
    const sbUrl = pathToFileURL(path.join(repoRoot, 'server/services/side-branches.js')).href;
    const xsStoreUrl = pathToFileURL(path.join(repoRoot, 'server/services/xsession-store.js')).href;
    const script = `
      import { randomUUID } from 'node:crypto';
      import { registerSideBranch, updateSideBranch, onSideBranchTurnEnd, getSideBranchAsync } from ${JSON.stringify(sbUrl)};
      import { listXsMessages } from ${JSON.stringify(xsStoreUrl)};

      const projectHash = ${JSON.stringify(projectHash)};
      const cwd = ${JSON.stringify(tmpHome)};
      const [pA, bA, pB, bB] = ${JSON.stringify([pA, bA, pB, bB])};

      await registerSideBranch({
        sessionId: bA, parentSessionId: pA, forkedFromSessionId: pA, projectHash,
        parentPermissionMode: 'default', maxPermissionClass: 'guarded', notifyParent: true, noTools: false,
      });
      await registerSideBranch({
        sessionId: bB, parentSessionId: pB, forkedFromSessionId: pB, projectHash,
        parentPermissionMode: 'default', maxPermissionClass: 'guarded', notifyParent: true, noTools: false,
      });

      // Case A: 在 150ms fallback jsonl 等待窗口内关闭 notifyParent -> 复查须放弃发送
      const tA = onSideBranchTurnEnd({ sessionId: bA, outcome: 'completed', runId: 'run-' + randomUUID(), turnEpoch: 1, cwd });
      await new Promise((r) => setTimeout(r, 30));
      await updateSideBranch(bA, { notifyParent: false });
      await tA;

      // Case B: 在 150ms fallback jsonl 等待窗口内写入最新 lastNotifiedAt -> 复查须守住 10s 冷却
      const tB = onSideBranchTurnEnd({ sessionId: bB, outcome: 'completed', runId: 'run-' + randomUUID(), turnEpoch: 1, cwd });
      await new Promise((r) => setTimeout(r, 30));
      await updateSideBranch(bB, { lastNotifiedAt: Date.now() });
      await tB;

      const inbox = await listXsMessages();
      const hitsA = inbox.filter((m) => m.to?.sessionId?.toLowerCase() === pA.toLowerCase()).length;
      const hitsB = inbox.filter((m) => m.to?.sessionId?.toLowerCase() === pB.toLowerCase()).length;
      const recB = await getSideBranchAsync(bB);
      console.log(JSON.stringify({ hitsA, hitsB, reasonB: recB?.lastNotifyStatus?.reason ?? null }));
    `;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, HOME: tmpHome },
      encoding: 'utf8',
    }).trim().split('\n').pop();
    const res = JSON.parse(out);
    assert.equal(res.hitsA, 0, `异步让出后关闭 notifyParent 不得误发: ${out}`);
    assert.equal(res.hitsB, 0, `异步让出后命中 10s 冷却不得误发: ${out}`);
    assert.equal(res.reasonB, 'COOLDOWN', `Case B 须记为 COOLDOWN: ${out}`);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('R6回归：parseSummaryStdout 拦截全部异常 JSON / 错误帧，sliceTailUtf8Clean 零 U+FFFD，热切后对称复核', () => {
  // 1) 异常 JSON / 错误对象绝不穿透回落 raw，前序 assistant + 末尾 error 整体判失败
  const failPayloads = [
    JSON.stringify({ type: 'error', is_error: true }),
    JSON.stringify({ type: 'result', subtype: 'error_during_execution', result: 'should not leak' }),
    JSON.stringify({ type: 'system', subtype: 'init', session_id: 'abc' }),
    JSON.stringify({ foo: 'bar' }),
    JSON.stringify([{ type: 'assistant', message: { content: [{ type: 'text', text: 'partial' }] } }, { type: 'error', is_error: true }]),
    [
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '前序中途回答' }] } }),
      JSON.stringify({ type: 'error', error: '末尾异常' }),
    ].join('\n'),
  ];
  for (const p of failPayloads) {
    assert.equal(parseSummaryStdout(p), '', `异常/无正文 JSON 必须返回空串: ${p}`);
  }
  assert.equal(parseSummaryStdout('这是一段纯文本摘要'), '这是一段纯文本摘要');

  // 2) 多字节中文尾部截断跳过续字节，绝无 U+FFFD
  const longZh = '你好世界测试中文截断😀'.repeat(20);
  for (const maxBytes of [5, 10, 11, 13, 17, 25]) {
    const sliced = sliceTailUtf8Clean(longZh, maxBytes);
    assert.ok(Buffer.byteLength(sliced, 'utf8') <= maxBytes, `截断字节数须 <= ${maxBytes}`);
    assert.equal(sliced.includes('\uFFFD'), false, `maxBytes=${maxBytes} 截断不得产生 U+FFFD`);
  }

  // 3) tryReuseIdleSlot 热切后对称复核：即使 chosenMode === receiptMode 也拦截越权与 noTools 收紧
  const prevHome = process.env.HOME;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'r345-r6-reuse-'));
  process.env.HOME = tmpHome;
  _resetSideBranchesCacheForTest();
  try {
    const pid = randomUUID();
    const bid = randomUUID();
    assert.equal(shouldRejectReuseAfterHotSwitch(
      { sessionId: bid, parentSessionId: pid, maxPermissionClass: 'guarded', noTools: false },
      { chosenMode: 'bypassPermissions', receiptMode: 'bypassPermissions', slotNoTools: false },
    ), true);
    assert.equal(shouldRejectReuseAfterHotSwitch(
      { sessionId: bid, parentSessionId: pid, maxPermissionClass: 'permissive', noTools: true },
      { chosenMode: 'default', receiptMode: 'default', slotNoTools: false },
    ), true);
    assert.equal(shouldRejectReuseAfterHotSwitch(
      { sessionId: bid, parentSessionId: pid, maxPermissionClass: 'permissive', noTools: false },
      { chosenMode: 'default', receiptMode: 'default', slotNoTools: false },
    ), false);

    // 内存收紧屏障生效时，即使记录本身仍是 permissive 也拒走复用
    void onSideBranchModeChange({ sessionId: pid, mode: 'default' });
    assert.equal(shouldRejectReuseAfterHotSwitch(
      { sessionId: bid, parentSessionId: pid, maxPermissionClass: 'permissive', noTools: false },
      { chosenMode: 'bypassPermissions', receiptMode: 'bypassPermissions', slotNoTools: false },
    ), true);
  } finally {
    process.env.HOME = prevHome;
    _resetSideBranchesCacheForTest();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('T24因果一致性回归：pendingNotifyStatus 在持久化完成前即对同步/列表查询可见且按 token 精准清理', async () => {
  const prevHome = process.env.HOME;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'r345-t24-causal-'));
  process.env.HOME = tmpHome;
  _resetSideBranchesCacheForTest();

  try {
    const parentId = randomUUID();
    const branchId = randomUUID();
    await registerSideBranch({
      sessionId: branchId,
      parentSessionId: parentId,
      forkedFromSessionId: parentId,
      projectHash: 'p-t24',
      parentPermissionMode: 'default',
      maxPermissionClass: 'guarded',
      notifyParent: true,
      noTools: false,
    });
    assert.equal(getSideBranchSync(branchId).lastNotifyStatus, null);

    // 1) 在持久化完成前同步写入 pendingNotifyStatus -> getSideBranchSync 与 listSideBranches 立即一致可见
    const tok1 = Symbol('turn-1');
    const st1 = { state: 'card', reason: 'class-mismatch', messageId: randomUUID(), at: new Date().toISOString() };
    setPendingNotifyStatus(branchId, st1, tok1);
    assert.deepEqual(getSideBranchSync(branchId).lastNotifyStatus, st1);
    const listed = await listSideBranches({ projectHash: 'p-t24', parentSessionId: parentId });
    assert.deepEqual(listed[branchId]?.lastNotifyStatus, st1);

    // 2) 后发回合覆盖 token 后，前发回合的清理不得误清后发回合状态
    const tok2 = Symbol('turn-2');
    const st2 = { state: 'queued', reason: null, messageId: randomUUID(), at: new Date().toISOString() };
    setPendingNotifyStatus(branchId, st2, tok2);
    clearPendingNotifyStatus(branchId, tok1);
    assert.deepEqual(getSideBranchSync(branchId).lastNotifyStatus, st2);

    // 3) 异常回滚/持久化完成后以正确 token 精准清理，不留脏态
    clearPendingNotifyStatus(branchId, tok2);
    assert.equal(getSideBranchSync(branchId).lastNotifyStatus, null);
    const listedAfter = await listSideBranches({ projectHash: 'p-t24', parentSessionId: parentId });
    assert.equal(listedAfter[branchId]?.lastNotifyStatus, null);
  } finally {
    process.env.HOME = prevHome;
    _resetSideBranchesCacheForTest();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('R7回归：session-sync 删除/清表联动收紧子支线且拒绝越权写 guarded 支线', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'r345-r7-sync-'));
  try {
    const guiDir = path.join(tmpHome, '.claude-gui');
    fs.mkdirSync(guiDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(guiDir, 'prefs.json'), JSON.stringify({ xsEnabled: false }), { mode: 0o600 });

    const pA = randomUUID();
    const bA = randomUUID();
    const pB = randomUUID();
    const bB = randomUUID();
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
    const chatUrl = pathToFileURL(path.join(repoRoot, 'server/routes/chat.js')).href;
    const prefsUrl = pathToFileURL(path.join(repoRoot, 'server/routes/prefs.js')).href;
    const sbUrl = pathToFileURL(path.join(repoRoot, 'server/services/side-branches.js')).href;
    const sbRouteUrl = pathToFileURL(path.join(repoRoot, 'server/routes/side-branches.js')).href;

    const script = `
      import http from 'node:http';
      import express from 'express';
      import { recordConfirmedSessionMode, getConfirmedSessionMode } from ${JSON.stringify(chatUrl)};
      import prefsRouter from ${JSON.stringify(prefsUrl)};
      import { registerSideBranch, getSideBranchAsync, getResidentAuthoritativeMode } from ${JSON.stringify(sbUrl)};
      import { resolveEffectiveBranchPermissions } from ${JSON.stringify(sbRouteUrl)};

      const app = express();
      app.use(express.json());
      app.use('/api', prefsRouter);
      const server = http.createServer(app);
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const { port } = server.address();

      const put = (body) => new Promise((resolve, reject) => {
        const data = JSON.stringify(body);
        const req = http.request({
          hostname: '127.0.0.1', port, method: 'PUT', path: '/api/prefs/session-sync',
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), Host: '127.0.0.1:' + port },
        }, (res) => {
          let buf = '';
          res.on('data', (c) => { buf += c; });
          res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(buf) }));
        });
        req.on('error', reject);
        req.write(data);
        req.end();
      });

      const [pA, bA, pB, bB] = ${JSON.stringify([pA, bA, pB, bB])};

      // 场景 1：pA 为 bypassPermissions + permissive 子支线 bA -> value:null 回退默认
      await put({ kind: 'permissionMode', sessionId: pA, value: 'bypassPermissions' });
      recordConfirmedSessionMode(pA, 'bypassPermissions');
      await registerSideBranch({
        sessionId: bA, parentSessionId: pA, forkedFromSessionId: pA,
        projectHash: 'p-r7', parentPermissionMode: 'bypassPermissions', maxPermissionClass: 'permissive',
        notifyParent: false, noTools: false,
      });
      const rNull = await put({ kind: 'permissionMode', sessionId: pA, value: null });
      const bAAfter = await getSideBranchAsync(bA);
      const pAMode = getResidentAuthoritativeMode(pA);
      const newFromPA = resolveEffectiveBranchPermissions({ flattenedToRoot: false, rootMode: pAMode, srcMode: pAMode });

      // 场景 2：pB 为 bypassPermissions + permissive 子支线 bB -> clear:'permissionModes'
      await put({ kind: 'permissionMode', sessionId: pB, value: 'bypassPermissions' });
      recordConfirmedSessionMode(pB, 'bypassPermissions');
      await registerSideBranch({
        sessionId: bB, parentSessionId: pB, forkedFromSessionId: pB,
        projectHash: 'p-r7', parentPermissionMode: 'bypassPermissions', maxPermissionClass: 'permissive',
        notifyParent: false, noTools: false,
      });
      const rClear = await put({ clear: 'permissionModes' });
      const bBAfter = await getSideBranchAsync(bB);
      const pBMode = getResidentAuthoritativeMode(pB);
      const newFromPB = resolveEffectiveBranchPermissions({ flattenedToRoot: false, rootMode: pBMode, srcMode: pBMode });

      // 场景 3：向已收紧 guarded 的支线 bA 写入 bypassPermissions -> 403 且不污染常驻缓存与 prefs
      const rReject = await put({ kind: 'permissionMode', sessionId: bA, value: 'bypassPermissions' });
      const bAConfirmed = getConfirmedSessionMode(bA);
      const bAPersisted = rClear.json?.permissionModes?.[bA] ?? null;

      await new Promise((r) => server.close(r));
      console.log(JSON.stringify({
        rNullStatus: rNull.status,
        pAMode,
        bAClass: bAAfter?.maxPermissionClass,
        newFromPAClass: newFromPA.maxPermissionClass,
        rClearStatus: rClear.status,
        pBMode,
        bBClass: bBAfter?.maxPermissionClass,
        newFromPBClass: newFromPB.maxPermissionClass,
        rRejectStatus: rReject.status,
        rRejectCode: rReject.json?.code ?? null,
        bAConfirmed,
        bAPersisted,
      }));
    `;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, HOME: tmpHome },
      encoding: 'utf8',
    }).trim().split('\n').pop();
    const res = JSON.parse(out);
    assert.equal(res.rNullStatus, 200);
    assert.equal(res.pAMode, 'default');
    assert.equal(res.bAClass, 'guarded');
    assert.equal(res.newFromPAClass, 'guarded');
    assert.equal(res.rClearStatus, 200);
    assert.equal(res.pBMode, 'default');
    assert.equal(res.bBClass, 'guarded');
    assert.equal(res.newFromPBClass, 'guarded');
    assert.equal(res.rRejectStatus, 403);
    assert.equal(res.rRejectCode, 'SIDE_BRANCH_PERMISSION_EXCEEDED');
    assert.notEqual(res.bAConfirmed, 'bypassPermissions');
    assert.equal(res.bAPersisted, null);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('R7回归：parseSummaryStdout 拦截截断/损坏 JSON 且 summarize 子进程抗 EPIPE 并按 close 收齐尾段输出', () => {
  const brokenPayloads = [
    '{"type":"result","is_error":true,"result":"boom',
    '[broken array',
    '{"type":"assistant","message":{"content":[{"type":"text","text":"ok"}]}}\n{"type":"result","is_error":true',
    '正常文本摘要\n{半截JSON',
  ];
  for (const p of brokenPayloads) {
    assert.equal(parseSummaryStdout(p), '', `截断/损坏 JSON 必须返回空串: ${p}`);
  }

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'r345-r7-sum-'));
  const binDir = path.join(tmpHome, 'bin');
  try {
    const projectHash = 'proj-r7-sum';
    const projDir = path.join(tmpHome, '.claude', 'projects', projectHash);
    fs.mkdirSync(projDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(tmpHome, '.claude-gui'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(tmpHome, '.claude-gui', 'prefs.json'), JSON.stringify({}), { mode: 0o600 });

    const parentId = randomUUID();
    const branchId = randomUUID();
    const u1 = randomUUID();
    const a1 = randomUUID();
    const bigText = '中文摘要压测数据'.repeat(8000);
    const lines = [
      JSON.stringify(mkUser(u1, null, bigText)),
      JSON.stringify(mkAsstText(a1, u1, '这是支线的回复结论。')),
    ].join('\n') + '\n';
    fs.writeFileSync(path.join(projDir, `${parentId}.jsonl`), lines);
    fs.writeFileSync(path.join(projDir, `${branchId}.jsonl`), lines);

    const claudeScript = path.join(binDir, 'claude');
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
    const sbRouteUrl = pathToFileURL(path.join(repoRoot, 'server/routes/side-branches.js')).href;
    const sbUrl = pathToFileURL(path.join(repoRoot, 'server/services/side-branches.js')).href;

    const runSummarizeCase = (cliBody) => {
      fs.writeFileSync(claudeScript, `#!/usr/bin/env node\n${cliBody}\n`, { mode: 0o755 });
      const driver = `
        import http from 'node:http';
        import express from 'express';
        import sbRouter from ${JSON.stringify(sbRouteUrl)};
        import { registerSideBranch } from ${JSON.stringify(sbUrl)};

        let uncaught = null;
        process.on('uncaughtException', (err) => { uncaught = String(err?.code || err?.message || err); });

        await registerSideBranch({
          sessionId: ${JSON.stringify(branchId)},
          parentSessionId: ${JSON.stringify(parentId)},
          forkedFromSessionId: ${JSON.stringify(parentId)},
          projectHash: ${JSON.stringify(projectHash)},
          parentPermissionMode: 'default',
          maxPermissionClass: 'guarded',
          notifyParent: false,
          noTools: false,
        });

        const app = express();
        app.use(express.json());
        app.use('/api', sbRouter);
        const server = http.createServer(app);
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        const { port } = server.address();

        const resp = await new Promise((resolve, reject) => {
          const body = JSON.stringify({ projectHash: ${JSON.stringify(projectHash)} });
          const req = http.request({
            hostname: '127.0.0.1', port, method: 'POST',
            path: '/api/side-branches/' + ${JSON.stringify(branchId)} + '/summarize',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), Host: '127.0.0.1:' + port },
          }, (res) => {
            let buf = '';
            res.on('data', (c) => { buf += c; });
            res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(buf) }));
          });
          req.on('error', reject);
          req.write(body);
          req.end();
        });
        await new Promise((r) => setTimeout(r, 30));
        await new Promise((r) => server.close(r));
        console.log(JSON.stringify({ status: resp.status, json: resp.json, uncaught }));
      `;
      const out = execFileSync(process.execPath, ['--input-type=module', '-e', driver], {
        env: { ...process.env, HOME: tmpHome, PATH: `${binDir}:${process.env.PATH || ''}` },
        encoding: 'utf8',
      }).trim().split('\n').pop();
      return JSON.parse(out);
    };

    // Case 1: 子进程秒退（不读大 stdin），验证不触发未捕获 EPIPE 且返回 500 失败码
    const epipeRes = runSummarizeCase('process.exit(0);');
    assert.equal(epipeRes.uncaught, null, `秒退不得触发未捕获异常: ${JSON.stringify(epipeRes)}`);
    assert.equal(epipeRes.status, 500);
    assert.equal(epipeRes.json?.code, 'SIDE_BRANCH_SUMMARY_FAILED');

    // Case 2: 子进程输出完整 JSON（分片写入末尾），验证按 close 收齐完整摘要
    const okRes = runSummarizeCase(
      'process.stdout.write(JSON.stringify({ type: "result", is_error: false, result: "完整尾段摘要" })); process.stdout.end(() => process.exit(0));',
    );
    assert.equal(okRes.uncaught, null);
    assert.equal(okRes.status, 200);
    assert.equal(okRes.json?.summary, '完整尾段摘要');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('R8回归：session-sync clear/kind 互斥 400 零污染 + NDJSON 数组错误帧拦截 + updateSideBranch 叠加屏障投影', async () => {
  // 1) 多行 NDJSON 含数组错误帧一律返 ''
  const ndjsonArrayErr = [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '前序内容' }] } }),
    JSON.stringify([{ type: 'error', is_error: true }]),
  ].join('\n');
  assert.equal(parseSummaryStdout(ndjsonArrayErr), '');

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'r345-r8-'));
  const prevHome = process.env.HOME;
  process.env.HOME = tmpHome;
  _resetSideBranchesCacheForTest();
  try {
    const guiDir = path.join(tmpHome, '.claude-gui');
    fs.mkdirSync(guiDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(guiDir, 'prefs.json'), JSON.stringify({ xsEnabled: false }), { mode: 0o600 });

    const sidPerm = randomUUID();
    const sidModel = randomUUID();
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
    const chatUrl = pathToFileURL(path.join(repoRoot, 'server/routes/chat.js')).href;
    const prefsUrl = pathToFileURL(path.join(repoRoot, 'server/routes/prefs.js')).href;
    const sbUrl = pathToFileURL(path.join(repoRoot, 'server/services/side-branches.js')).href;

    const script = `
      import http from 'node:http';
      import express from 'express';
      import { getConfirmedSessionMode } from ${JSON.stringify(chatUrl)};
      import prefsRouter from ${JSON.stringify(prefsUrl)};
      import { getResidentAuthoritativeMode } from ${JSON.stringify(sbUrl)};

      const app = express();
      app.use(express.json());
      app.use('/api', prefsRouter);
      const server = http.createServer(app);
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const { port } = server.address();

      const put = (body) => new Promise((resolve, reject) => {
        const data = JSON.stringify(body);
        const req = http.request({
          hostname: '127.0.0.1', port, method: 'PUT', path: '/api/prefs/session-sync',
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), Host: '127.0.0.1:' + port },
        }, (res) => {
          let buf = '';
          res.on('data', (c) => { buf += c; });
          res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(buf) }));
        });
        req.on('error', reject);
        req.write(data);
        req.end();
      });

      const r1 = await put({ clear: 'permissionModes', kind: 'permissionMode', sessionId: ${JSON.stringify(sidPerm)}, value: 'bypassPermissions' });
      const r2 = await put({ clear: 'modelPins', kind: 'permissionMode', sessionId: ${JSON.stringify(sidModel)}, value: 'bypassPermissions' });
      await new Promise((r) => server.close(r));
      console.log(JSON.stringify({
        s1: r1.status,
        s2: r2.status,
        c1: getConfirmedSessionMode(${JSON.stringify(sidPerm)}),
        res1: getResidentAuthoritativeMode(${JSON.stringify(sidPerm)}),
        c2: getConfirmedSessionMode(${JSON.stringify(sidModel)}),
        res2: getResidentAuthoritativeMode(${JSON.stringify(sidModel)}),
      }));
    `;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, HOME: tmpHome },
      encoding: 'utf8',
    }).trim().split('\n').pop();
    const res = JSON.parse(out);
    assert.equal(res.s1, 400);
    assert.equal(res.s2, 400);
    assert.equal(res.c1, null);
    assert.equal(res.res1, null);
    assert.equal(res.c2, null);
    assert.equal(res.res2, null);

    // 2) updateSideBranch 返回叠加实时屏障后的投影
    const parentId = randomUUID();
    const branchId = randomUUID();
    await registerSideBranch({
      sessionId: branchId,
      parentSessionId: parentId,
      forkedFromSessionId: parentId,
      projectHash: 'p-r8',
      parentPermissionMode: 'bypassPermissions',
      maxPermissionClass: 'permissive',
      notifyParent: false,
      noTools: false,
    });
    const tightenPromise = onSideBranchModeChange({ sessionId: parentId, mode: 'default' });
    const pendingTok = Symbol('r8-notify');
    const pendingStatus = { state: 'card', reason: 'class-mismatch', messageId: randomUUID(), at: new Date().toISOString() };
    setPendingNotifyStatus(branchId, pendingStatus, pendingTok);
    const updatedProj = await updateSideBranch(branchId, { notifyParent: true });
    assert.equal(updatedProj.maxPermissionClass, 'guarded');
    assert.deepEqual(updatedProj.lastNotifyStatus, pendingStatus);
    clearPendingNotifyStatus(branchId, pendingTok);
    await tightenPromise;
  } finally {
    process.env.HOME = prevHome;
    _resetSideBranchesCacheForTest();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('0.2.509 W-A8: side-branches 摘要与 claudeSpawn 统一默认启用 windowsHide: true 防 Windows 弹黑窗', () => {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const sideBranchesRoute = fs.readFileSync(path.join(rootDir, 'server/routes/side-branches.js'), 'utf8');
  const chatRoute = fs.readFileSync(path.join(rootDir, 'server/routes/chat.js'), 'utf8');
  assert.match(sideBranchesRoute, /claudeSpawn\(args,\s*\{[\s\S]{0,240}windowsHide:\s*true/);
  assert.match(chatRoute, /export function claudeSpawn\(args, opts\)[\s\S]{0,300}opts\.windowsHide\s*=\s*true/);
});
