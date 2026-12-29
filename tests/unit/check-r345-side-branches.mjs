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
import {
  findSafeBranchAnchor,
  resolveRootParent,
  checkBranchPermissionCeiling,
  sanitizeBranchTitle,
  neutralizeSummaryTranscript,
  extractLastTurnAssistantTextFromRecords,
  publicBranchMeta,
  loadSideBranches,
  registerSideBranch,
  updateSideBranch,
  detachChildrenOf,
  _resetSideBranchesCacheForTest,
} from '../../server/services/side-branches.js';
import {
  createSessionMonitorState,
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
