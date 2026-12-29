// r345-side-branch-sessions 纯黑盒 API 验收（一）：T01–T06（覆盖 B01–B06）
// 支线创建、上下文与配置继承、并行隔离零污染、前缀平衡安全截断、显式 upToUuid、上限配额与防套娃归平
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  startIsolatedServer,
  newUuid,
  uniq,
  sha256File,
  waitFor,
  sleep,
  assertPublicBranchMeta,
} from './helpers/harness.mjs';

const srv = await startIsolatedServer({ tag: 'api-lifecycle' });
after(async () => { await srv.stop(); });

function countJsonlFiles(dir) {
  return fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).length;
}

/** 校验消息数组中不存在悬空未闭合的 tool_use（同时覆盖原始 content 块与解析视图 toolCalls）。 */
function assertZeroDanglingToolUse(messages, label) {
  const pending = new Set();
  const danglingToolCalls = [];
  for (const msg of messages) {
    const content = msg?.message?.content ?? msg?.content;
    if (Array.isArray(content)) {
      for (const blk of content) {
        if (blk?.type === 'tool_use' && blk.id) pending.add(blk.id);
        if (blk?.type === 'tool_result' && blk.tool_use_id) pending.delete(blk.tool_use_id);
      }
    }
    if (Array.isArray(msg?.toolCalls)) {
      for (const tc of msg.toolCalls) {
        if (!tc || tc.result === undefined || tc.result === null) {
          danglingToolCalls.push(tc?.id || tc?.name || '<missing-tool-call>');
        }
      }
    }
  }
  assert.deepEqual([...pending], [], `${label}: 严禁残留悬空未闭合 tool_use`);
  assert.deepEqual(danglingToolCalls, [], `${label}: 严禁 toolCalls 中残留缺失 result 的未闭合工具调用`);
}

function extractTextPiece(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(extractTextPiece).filter(Boolean).join(' ');
  if (typeof node === 'object') {
    const segs = [];
    if (typeof node.text === 'string') segs.push(node.text);
    else if (Array.isArray(node.text)) segs.push(extractTextPiece(node.text));
    if (typeof node.content === 'string') segs.push(node.content);
    else if (Array.isArray(node.content)) segs.push(extractTextPiece(node.content));
    return segs.filter(Boolean).join(' ');
  }
  return '';
}

function flattenText(messages) {
  return messages.map((m) => {
    const parts = [];
    if (typeof m?.text === 'string') {
      parts.push(m.text);
    } else if (Array.isArray(m?.text)) {
      parts.push(extractTextPiece(m.text));
    }
    if (Array.isArray(m?.blocks)) {
      parts.push(extractTextPiece(m.blocks));
    }
    const c = m?.message?.content ?? m?.content;
    if (typeof c === 'string') {
      parts.push(c);
    } else if (Array.isArray(c)) {
      parts.push(extractTextPiece(c));
    }
    return parts.filter(Boolean).join(' ');
  }).filter(Boolean).join('\n');
}

test('T01 [B01] 基础创建与上下文及配置继承，主会话历史文件校验和在派生及支线多轮对话后 100% 不变', async () => {
  const ws = srv.createWorkspace('b01');
  const parent = srv.seedSession(ws, {
    title: 'B01主会话',
    model: 'claude-opus-4-6',
    effort: 'high',
    turns: [
      { q: 'B01第一轮提问：核心架构', a: 'B01_PARENT_ANS_1' },
      { q: 'B01第二轮提问：风险核对', a: 'B01_PARENT_ANS_2' },
    ],
  });

  // 显式固化父会话模型、思考强度与权限档位（规划档）
  assert.equal((await srv.api('PUT', '/api/prefs/session-sync', { kind: 'modelPin', sessionId: parent.sid, value: 'claude-opus-4-6' })).status, 200);
  assert.equal((await srv.api('PUT', '/api/prefs/session-sync', { kind: 'permissionMode', sessionId: parent.sid, value: 'plan' })).status, 200);
  const beforeHash = sha256File(parent.file);

  const created = await srv.api('POST', '/api/side-branches', {
    parentSessionId: parent.sid,
    projectHash: ws.hash,
    title: 'B01架构核查支线',
  });
  assert.equal(created.status, 200, `创建支线应返回 200，实际 ${created.status}: ${created.text}`);
  assert.equal(created.json?.ok, true);
  assert.match(created.json?.sessionId || '', /^[0-9a-f-]{36}$/i);
  assert.notEqual(created.json.sessionId, parent.sid);
  assert.equal(created.json.parentSessionId, parent.sid);
  assert.equal(created.json.forkedFromSessionId, parent.sid);
  assert.equal(created.json.projectHash, ws.hash);
  assert.equal(created.json.title, 'B01架构核查支线');
  assert.equal(created.json.notifyParent, false);
  assert.equal(created.json.noTools, false);
  assert.equal(created.json.maxPermissionClass, 'guarded');
  assert.equal(created.json.flattenedToRoot, false);
  assert.equal(created.json.trimmedInFlightTurn, false);
  assertPublicBranchMeta(created.json.branch, 'T01 created.branch');

  const branchSid = created.json.sessionId;
  // 校验列表筛选查询
  const listed = await srv.api('GET', `/api/side-branches?projectHash=${encodeURIComponent(ws.hash)}&parentSessionId=${encodeURIComponent(parent.sid)}`);
  assert.equal(listed.status, 200);
  assert.equal(listed.json?.ok, true);
  assert.ok(listed.json?.branches?.[branchSid], 'GET /api/side-branches 须包含新建支线');
  assertPublicBranchMeta(listed.json.branches[branchSid], 'T01 listed.branch');

  // 校验支线完整继承主会话 2 轮既有历史
  const msgRes = await srv.api('GET', `/api/sessions/${branchSid}/messages?projectHash=${encodeURIComponent(ws.hash)}`);
  assert.equal(msgRes.status, 200, `读取支线历史应返回 200: ${msgRes.text}`);
  const msgList = Array.isArray(msgRes.json) ? msgRes.json : (msgRes.json?.messages || []);
  const allText = flattenText(msgList);
  assert.ok(allText.includes('B01_PARENT_ANS_1'), '支线须继承主会话第 1 轮回复');
  assert.ok(allText.includes('B01_PARENT_ANS_2'), '支线须继承主会话第 2 轮回复');

  // 校验配置继承（权限档位与模型）以及支线独立调整不反向影响主会话
  const syncAfterCreate = await srv.api('GET', '/api/prefs/session-sync');
  assert.equal(syncAfterCreate.status, 200);
  assert.equal(syncAfterCreate.json?.permissionModes?.[branchSid], 'plan', '支线须继承主会话的 plan 权限档位');
  assert.equal(syncAfterCreate.json?.modelPins?.[branchSid], 'claude-opus-4-6', '支线须继承主会话模型 claude-opus-4-6');

  // 支线改模型并独立进行 2 轮对话
  assert.equal((await srv.api('PUT', '/api/prefs/session-sync', { kind: 'modelPin', sessionId: branchSid, value: 'claude-sonnet-4-6' })).status, 200);
  await srv.sendAndWaitDone({ sessionId: branchSid, cwd: ws.cwd, prompt: 'B01支线独立提问1', model: 'claude-sonnet-4-6', effort: 'low', permissionMode: 'plan' });
  await srv.sendAndWaitDone({ sessionId: branchSid, cwd: ws.cwd, prompt: 'B01支线独立提问2', model: 'claude-sonnet-4-6', effort: 'low', permissionMode: 'plan' });

  // 主会话历史文件 SHA-256 100% 不变且主会话模型配置不受影响
  assert.equal(sha256File(parent.file), beforeHash, '派生及支线多轮对话后主会话历史文件 SHA-256 必须 100% 不变');
  const syncAfterBranch = await srv.api('GET', '/api/prefs/session-sync');
  assert.equal(syncAfterBranch.json?.modelPins?.[parent.sid], 'claude-opus-4-6', '支线改模型不得影响主会话模型');
  assert.equal(syncAfterBranch.json?.permissionModes?.[parent.sid], 'plan', '支线对话不得影响主会话权限档位');
});

test('T02 [B02] 主会话流式运行中并发派生 2 条支线并三路并行运行，互不打断、互不串台、主会话零污染', async () => {
  const ws = srv.createWorkspace('b02');
  const parent = srv.seedSession(ws, { title: 'B02运行中主会话' });
  const run = uniq('b02');
  const mainStartFile = `start-${run}.flag`;
  const mainReleaseFile = `go-${run}.flag`;

  srv.writeScript(`main_${run}`, [
    { touchFile: mainStartFile },
    { say: `B02_MAIN_PART1_${run}` },
    { waitFile: mainReleaseFile, timeoutMs: 30_000 },
    { say: `B02_MAIN_PART2_${run}` },
  ]);

  // 1) 启动主会话长流式回合
  const mainChat = await srv.api('POST', '/api/chat', {
    sessionId: parent.sid,
    cwd: ws.cwd,
    prompt: `主会话持续流式执行 R345_SCRIPT:main_${run}`,
    permissionMode: 'default',
  });
  assert.equal(mainChat.status, 200, `主会话启动应返 200: ${mainChat.text}`);
  const mainSse = srv.openSse(mainChat.json.pid);
  try {
    assert.ok(await waitFor(() => srv.hasCtl(mainStartFile), 15_000), '前置：主会话须已进入运行态');

    // 2) 主会话仍在流式期间并发创建 2 条支线
    const [c1, c2] = await Promise.all([
      srv.api('POST', '/api/side-branches', { parentSessionId: parent.sid, projectHash: ws.hash, title: 'B02并行支线1' }),
      srv.api('POST', '/api/side-branches', { parentSessionId: parent.sid, projectHash: ws.hash, title: 'B02并行支线2' }),
    ]);
    assert.equal(c1.status, 200, `支线1创建失败: ${c1.text}`);
    assert.equal(c2.status, 200, `支线2创建失败: ${c2.text}`);
    const b1 = c1.json.sessionId;
    const b2 = c2.json.sessionId;
    assert.notEqual(b1, b2);

    srv.writeScript(`b1_${run}`, [{ sleep: 150 }, { say: `B02_BRANCH1_ONLY_${run}` }]);
    srv.writeScript(`b2_${run}`, [{ sleep: 150 }, { say: `B02_BRANCH2_ONLY_${run}` }]);

    // 3) 同时在 2 条支线内发起并发提问（此时主会话仍未放行）
    const [r1, r2] = await Promise.all([
      srv.sendAndWaitDone({ sessionId: b1, cwd: ws.cwd, prompt: `支线1问题 R345_SCRIPT:b1_${run}`, permissionMode: 'default' }),
      srv.sendAndWaitDone({ sessionId: b2, cwd: ws.cwd, prompt: `支线2问题 R345_SCRIPT:b2_${run}`, permissionMode: 'default' }),
    ]);

    const t1 = JSON.stringify(r1.events);
    const t2 = JSON.stringify(r2.events);
    assert.ok(t1.includes(`B02_BRANCH1_ONLY_${run}`), '支线 1 须收到自身回复');
    assert.ok(!t1.includes(`B02_BRANCH2_ONLY_${run}`) && !t1.includes(`B02_MAIN_PART1_${run}`), '支线 1 不得串台支线 2 或主会话输出');
    assert.ok(t2.includes(`B02_BRANCH2_ONLY_${run}`), '支线 2 须收到自身回复');
    assert.ok(!t2.includes(`B02_BRANCH1_ONLY_${run}`) && !t2.includes(`B02_MAIN_PART1_${run}`), '支线 2 不得串台支线 1 或主会话输出');

    // 主会话在两条支线均完成后依然处于运行中未被提前打断
    assert.equal(mainSse.events.some((e) => e?.type === 'error'), false, '主会话事件流不得出现 error');
    assert.equal(mainSse.events.some((e) => e?.type === 'done'), false, '主会话在放行前不得被提前中断');

    // 4) 放行主会话并确认其完整收尾且历史文件零支线污染
    srv.touchCtl(mainReleaseFile);
    const doneEv = await mainSse.waitEvent((e) => e && (e.type === 'done' || e.type === 'result'), 20_000);
    assert.ok(doneEv, '主会话放行后须正常完成');
    await sleep(200);
    const mainRaw = fs.readFileSync(parent.file, 'utf8');
    assert.ok(mainRaw.includes(`B02_MAIN_PART2_${run}`), '主会话历史须包含自身完整输出');
    assert.ok(!mainRaw.includes(`B02_BRANCH1_ONLY_${run}`), '主会话历史严禁混入支线 1 内容');
    assert.ok(!mainRaw.includes(`B02_BRANCH2_ONLY_${run}`), '主会话历史严禁混入支线 2 内容');
  } finally {
    srv.touchCtl(mainReleaseFile);
    mainSse.close();
  }
});

test('T03 [B03] 拆分多工具仅部分闭合、废弃旧分支与第 1 轮在途工具的前缀平衡截断与列表可见续跑', async () => {
  const ws = srv.createWorkspace('b03');
  const t0 = Date.now() - 60_000;

  // ① 含废弃旧分支 + 活跃分支拆分两条工具调用（T2 已回结果，T3 未回结果）
  const sid1 = newUuid();
  const base1 = { sessionId: sid1, cwd: ws.cwd, version: '2.1.358', userType: 'external', isSidechain: false, gitBranch: '' };
  const [u1, a1, uOld, aOld, u2, a2T2, a2T3, u2Tr2] = Array.from({ length: 8 }, () => newUuid());
  const lines1 = [
    { ...base1, parentUuid: null, type: 'user', uuid: u1, timestamp: new Date(t0).toISOString(), message: { role: 'user', content: 'B03_U1_ROOT' } },
    { ...base1, parentUuid: u1, type: 'assistant', uuid: a1, timestamp: new Date(t0 + 1000).toISOString(), message: { id: 'm1', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', stop_reason: 'end_turn', content: [{ type: 'text', text: 'B03_A1_OK' }] } },
    // 废弃旧分支（挂在 a1 下，但后续不是活跃末端）
    { ...base1, parentUuid: a1, type: 'user', uuid: uOld, timestamp: new Date(t0 + 1500).toISOString(), message: { role: 'user', content: 'B03_ABANDONED_OLD_USER' } },
    { ...base1, parentUuid: uOld, type: 'assistant', uuid: aOld, timestamp: new Date(t0 + 1800).toISOString(), message: { id: 'mold', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', stop_reason: 'end_turn', content: [{ type: 'text', text: 'B03_ABANDONED_OLD_ASST' }] } },
    // 当前活跃分支：u2 -> a2T2(tool T2) -> a2T3(tool T3) -> u2Tr2(result T2)，T3 仍未闭合
    { ...base1, parentUuid: a1, type: 'user', uuid: u2, timestamp: new Date(t0 + 3000).toISOString(), message: { role: 'user', content: 'B03_ACTIVE_U2_BALANCED' } },
    { ...base1, parentUuid: u2, type: 'assistant', uuid: a2T2, timestamp: new Date(t0 + 4000).toISOString(), message: { id: 'm2a', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'toolu_b03_t2', name: 'Read', input: { file_path: 'a.txt' } }] } },
    { ...base1, parentUuid: a2T2, type: 'assistant', uuid: a2T3, timestamp: new Date(t0 + 4500).toISOString(), message: { id: 'm2b', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'toolu_b03_t3', name: 'Bash', input: { command: 'sleep 9' } }] } },
    { ...base1, parentUuid: a2T3, type: 'user', uuid: u2Tr2, timestamp: new Date(t0 + 5000).toISOString(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_b03_t2', content: 'READ_T2_RESULT' }] } },
  ];
  fs.writeFileSync(path.join(ws.pDir, `${sid1}.jsonl`), `${lines1.map((l) => JSON.stringify(l)).join('\n')}\n`);

  const r1 = await srv.api('POST', '/api/side-branches', { parentSessionId: sid1, projectHash: ws.hash });
  assert.equal(r1.status, 200, `场景①创建支线应返回 200: ${r1.text}`);
  assert.equal(r1.json?.trimmedInFlightTurn, true, '场景①存在未闭合拆分工具须返回 trimmedInFlightTurn: true');

  const m1Res = await srv.api('GET', `/api/sessions/${r1.json.sessionId}/messages?projectHash=${encodeURIComponent(ws.hash)}`);
  assert.equal(m1Res.status, 200);
  const msgs1 = Array.isArray(m1Res.json) ? m1Res.json : (m1Res.json?.messages || []);
  assertZeroDanglingToolUse(msgs1, 'B03 场景①');
  const txt1 = flattenText(msgs1);
  assert.ok(txt1.includes('B03_A1_OK'), '场景①须保留第 1 轮已闭合回复');
  assert.ok(txt1.includes('B03_ACTIVE_U2_BALANCED'), '场景①须保留最靠后的平衡节点 u2');
  assert.ok(!txt1.includes('B03_ABANDONED_OLD_ASST'), '场景①不得混入废弃旧分支');
  assert.ok(!JSON.stringify(msgs1).includes('toolu_b03_t3'), '场景①不得残留未闭合的 T3');
  assert.ok(!JSON.stringify(msgs1).includes('toolu_b03_t2'), '场景①前缀平衡截断不得误留被 T3 牵连的 T2');

  // ② 仅第 1 轮对话且在途工具尚未返回
  const sid2 = newUuid();
  const base2 = { sessionId: sid2, cwd: ws.cwd, version: '2.1.358', userType: 'external', isSidechain: false, gitBranch: '' };
  const [fU1, fA1] = [newUuid(), newUuid()];
  const lines2 = [
    { ...base2, parentUuid: null, type: 'user', uuid: fU1, timestamp: new Date(t0).toISOString(), message: { role: 'user', content: 'B03_FIRST_TURN_PROMPT' } },
    { ...base2, parentUuid: fU1, type: 'assistant', uuid: fA1, timestamp: new Date(t0 + 1000).toISOString(), message: { id: 'mf1', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'toolu_b03_first', name: 'Bash', input: { command: 'echo running' } }] } },
  ];
  fs.writeFileSync(path.join(ws.pDir, `${sid2}.jsonl`), `${lines2.map((l) => JSON.stringify(l)).join('\n')}\n`);

  const r2 = await srv.api('POST', '/api/side-branches', { parentSessionId: sid2, projectHash: ws.hash });
  assert.equal(r2.status, 200, `场景②第 1 轮在途工具创建支线应返回 200: ${r2.text}`);
  assert.equal(r2.json?.trimmedInFlightTurn, true);

  const m2Res = await srv.api('GET', `/api/sessions/${r2.json.sessionId}/messages?projectHash=${encodeURIComponent(ws.hash)}`);
  assert.equal(m2Res.status, 200);
  const msgs2 = Array.isArray(m2Res.json) ? m2Res.json : (m2Res.json?.messages || []);
  assertZeroDanglingToolUse(msgs2, 'B03 场景②');
  assert.ok(flattenText(msgs2).includes('B03_FIRST_TURN_PROMPT'), '场景②须保留首条用户提问');
  assert.ok(!JSON.stringify(msgs2).includes('toolu_b03_first'), '场景②不得残留未闭合在途工具');

  // 新支线在会话列表中正常可见且可续跑
  const listRes = await srv.api('GET', `/api/projects/${encodeURIComponent(ws.hash)}/sessions`);
  assert.equal(listRes.status, 200);
  const sessions = Array.isArray(listRes.json) ? listRes.json : (listRes.json?.sessions || []);
  assert.ok(sessions.some((s) => s.id === r2.json.sessionId || s.sessionId === r2.json.sessionId), '第 1 轮截断后的新支线须在会话列表中正常可见');
  const cont = await srv.sendAndWaitDone({ sessionId: r2.json.sessionId, cwd: ws.cwd, prompt: 'B03第1轮截断后续跑追问', permissionMode: 'default' });
  assert.ok(JSON.stringify(cont.events).includes('R345_REPLY'), '第 1 轮截断后的新支线追问须正常续跑');
});

test('T04 [B04] 显式 upToUuid 精确截断、未闭合中途节点回退、旧分支 409 与不存在锚点 404', async () => {
  const ws = srv.createWorkspace('b04');
  const sid = newUuid();
  const t0 = Date.now() - 80_000;
  const base = { sessionId: sid, cwd: ws.cwd, version: '2.1.358', userType: 'external', isSidechain: false, gitBranch: '' };
  const [u1, a1, uOff, aOff, u2, a2, u3, a3T1, a3T2, u3Tr1, u3Tr2, a3End, u4, a4] = Array.from({ length: 14 }, () => newUuid());

  const lines = [
    { ...base, parentUuid: null, type: 'user', uuid: u1, timestamp: new Date(t0).toISOString(), message: { role: 'user', content: 'B04_TURN1_Q' } },
    { ...base, parentUuid: u1, type: 'assistant', uuid: a1, timestamp: new Date(t0 + 1000).toISOString(), message: { id: 'b4m1', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', stop_reason: 'end_turn', content: [{ type: 'text', text: 'B04_TURN1_A' }] } },
    // 废弃旧分支
    { ...base, parentUuid: a1, type: 'user', uuid: uOff, timestamp: new Date(t0 + 1200).toISOString(), message: { role: 'user', content: 'B04_OFF_BRANCH_Q' } },
    { ...base, parentUuid: uOff, type: 'assistant', uuid: aOff, timestamp: new Date(t0 + 1400).toISOString(), message: { id: 'b4off', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', stop_reason: 'end_turn', content: [{ type: 'text', text: 'B04_OFF_BRANCH_A' }] } },
    // 活跃主分支第 2–4 轮（第 3 轮包含多步工具调用）
    { ...base, parentUuid: a1, type: 'user', uuid: u2, timestamp: new Date(t0 + 2000).toISOString(), message: { role: 'user', content: 'B04_TURN2_Q' } },
    { ...base, parentUuid: u2, type: 'assistant', uuid: a2, timestamp: new Date(t0 + 3000).toISOString(), message: { id: 'b4m2', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', stop_reason: 'end_turn', content: [{ type: 'text', text: 'B04_TURN2_A' }] } },
    { ...base, parentUuid: a2, type: 'user', uuid: u3, timestamp: new Date(t0 + 4000).toISOString(), message: { role: 'user', content: 'B04_TURN3_Q' } },
    { ...base, parentUuid: u3, type: 'assistant', uuid: a3T1, timestamp: new Date(t0 + 4500).toISOString(), message: { id: 'b4m3a', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'toolu_b04_1', name: 'Read', input: { file_path: 'x' } }] } },
    { ...base, parentUuid: a3T1, type: 'assistant', uuid: a3T2, timestamp: new Date(t0 + 4800).toISOString(), message: { id: 'b4m3b', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'toolu_b04_2', name: 'Read', input: { file_path: 'y' } }] } },
    { ...base, parentUuid: a3T2, type: 'user', uuid: u3Tr1, timestamp: new Date(t0 + 5100).toISOString(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_b04_1', content: 'R1' }] } },
    { ...base, parentUuid: u3Tr1, type: 'user', uuid: u3Tr2, timestamp: new Date(t0 + 5400).toISOString(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_b04_2', content: 'R2' }] } },
    { ...base, parentUuid: u3Tr2, type: 'assistant', uuid: a3End, timestamp: new Date(t0 + 6000).toISOString(), message: { id: 'b4m3end', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', stop_reason: 'end_turn', content: [{ type: 'text', text: 'B04_TURN3_A' }] } },
    { ...base, parentUuid: a3End, type: 'user', uuid: u4, timestamp: new Date(t0 + 7000).toISOString(), message: { role: 'user', content: 'B04_TURN4_Q' } },
    { ...base, parentUuid: u4, type: 'assistant', uuid: a4, timestamp: new Date(t0 + 8000).toISOString(), message: { id: 'b4m4', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', stop_reason: 'end_turn', content: [{ type: 'text', text: 'B04_TURN4_A' }] } },
  ];
  fs.writeFileSync(path.join(ws.pDir, `${sid}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);

  // ① 指向第 2 轮已闭合回复 a2
  const rExact = await srv.api('POST', '/api/side-branches', { parentSessionId: sid, projectHash: ws.hash, upToUuid: a2 });
  assert.equal(rExact.status, 200, `精确截断应返 200: ${rExact.text}`);
  assert.equal(rExact.json?.trimmedInFlightTurn, false);
  const mExact = await srv.api('GET', `/api/sessions/${rExact.json.sessionId}/messages?projectHash=${encodeURIComponent(ws.hash)}`);
  const txtExact = flattenText(Array.isArray(mExact.json) ? mExact.json : (mExact.json?.messages || []));
  assert.ok(txtExact.includes('B04_TURN1_A') && txtExact.includes('B04_TURN2_A'), '精确截断须保留第 1、2 轮');
  assert.ok(!txtExact.includes('B04_TURN3_Q') && !txtExact.includes('B04_TURN4_A'), '精确截断不得包含第 3、4 轮');

  // ② 指向活跃分支中途未闭合节点 u3Tr1（此时 toolu_b04_2 未返回结果）
  const rMid = await srv.api('POST', '/api/side-branches', { parentSessionId: sid, projectHash: ws.hash, upToUuid: u3Tr1 });
  assert.equal(rMid.status, 200, `中途未闭合节点应自动回退返 200: ${rMid.text}`);
  assert.equal(rMid.json?.trimmedInFlightTurn, true);
  const mMidRes = await srv.api('GET', `/api/sessions/${rMid.json.sessionId}/messages?projectHash=${encodeURIComponent(ws.hash)}`);
  const msgsMid = Array.isArray(mMidRes.json) ? mMidRes.json : (mMidRes.json?.messages || []);
  assertZeroDanglingToolUse(msgsMid, 'B04 中途未闭合回退');
  assert.ok(flattenText(msgsMid).includes('B04_TURN3_Q'), '回退后须保留此前平衡节点 u3');
  assert.ok(!JSON.stringify(msgsMid).includes('toolu_b04_2'), '回退后不得残留未闭合工具 toolu_b04_2');

  // ③ 指向废弃旧分支 aOff → 409 FORK_ANCHOR_OFF_BRANCH 且不创建新文件
  const filesBeforeOff = countJsonlFiles(ws.pDir);
  const rOff = await srv.api('POST', '/api/side-branches', { parentSessionId: sid, projectHash: ws.hash, upToUuid: aOff });
  assert.equal(rOff.status, 409, `旧分支锚点应返 409，实际 ${rOff.status}: ${rOff.text}`);
  assert.equal(rOff.json?.ok, false);
  assert.equal(rOff.json?.code, 'FORK_ANCHOR_OFF_BRANCH');
  assert.equal(countJsonlFiles(ws.pDir), filesBeforeOff, '旧分支被拒后不得创建新会话文件');

  // ④ 不存在的 UUID → 404 ANCHOR_NOT_FOUND
  const rMiss = await srv.api('POST', '/api/side-branches', { parentSessionId: sid, projectHash: ws.hash, upToUuid: newUuid() });
  assert.equal(rMiss.status, 404, `不存在锚点应返 404，实际 ${rMiss.status}: ${rMiss.text}`);
  assert.equal(rMiss.json?.ok, false);
  assert.equal(rMiss.json?.code, 'ANCHOR_NOT_FOUND');
});

test('T05 [B05] 空/仅元数据/待回退/已归档会话 409 拒绝，与单主会话 20 条上限（顺序+并发预占）429 及删除释放配额', async () => {
  const ws = srv.createWorkspace('b05');

  // ① 0 字节会话 & 仅 summary 元数据会话 -> 409 SESSION_EMPTY
  const emptySid = newUuid();
  fs.writeFileSync(path.join(ws.pDir, `${emptySid}.jsonl`), '');
  const rEmpty = await srv.api('POST', '/api/side-branches', { parentSessionId: emptySid, projectHash: ws.hash });
  assert.equal(rEmpty.status, 409, `0 字节会话应返 409: ${rEmpty.text}`);
  assert.equal(rEmpty.json?.code, 'SESSION_EMPTY');

  const metaOnlySid = newUuid();
  fs.writeFileSync(path.join(ws.pDir, `${metaOnlySid}.jsonl`), `${JSON.stringify({ type: 'summary', summary: '仅元数据无真实消息', leafUuid: newUuid() })}\n`);
  const rMeta = await srv.api('POST', '/api/side-branches', { parentSessionId: metaOnlySid, projectHash: ws.hash });
  assert.equal(rMeta.status, 409, `仅元数据会话应返 409: ${rMeta.text}`);
  assert.equal(rMeta.json?.code, 'SESSION_EMPTY');

  // ② 待生效回退点会话（经公开 trim 接口建立回退点）-> 409 SESSION_REWIND_PENDING
  const rewindParent = srv.seedSession(ws, { title: 'B05待回退会话' });
  const pv = await srv.api('POST', `/api/sessions/${rewindParent.sid}/trim`, {
    projectHash: ws.hash,
    uuid: rewindParent.uuids[1].uId,
    dryRun: true,
  });
  assert.equal(pv.status, 200, `前置 trim 预览应返 200: ${pv.text}`);
  const sub = await srv.api('POST', `/api/sessions/${rewindParent.sid}/trim`, {
    projectHash: ws.hash,
    uuid: rewindParent.uuids[1].uId,
    dryRun: false,
    baseVersion: pv.json.baseVersion,
    previewToken: pv.json.previewToken,
  });
  assert.equal(sub.status, 200, `前置 trim 提交应返 200: ${sub.text}`);
  const rRewind = await srv.api('POST', '/api/side-branches', { parentSessionId: rewindParent.sid, projectHash: ws.hash });
  assert.equal(rRewind.status, 409, `待生效回退点会话应返 409: ${rRewind.text}`);
  assert.equal(rRewind.json?.code, 'SESSION_REWIND_PENDING');

  // ③ 已归档会话 -> 409 PARENT_ARCHIVED
  const archParent = srv.seedSession(ws, { title: 'B05已归档会话', archived: true });
  const rArch = await srv.api('POST', '/api/side-branches', { parentSessionId: archParent.sid, projectHash: ws.hash });
  assert.equal(rArch.status, 409, `已归档会话应返 409: ${rArch.text}`);
  assert.equal(rArch.json?.code, 'PARENT_ARCHIVED');

  // ④ 同一主会话本机顺序创建 15 条 + 并发发起 10 条（测试上限 20 与并发在途预占，不误撞本机 60/min 频控）
  const capParent = srv.seedSession(ws, { title: 'B05配额测试主会话' });
  const filesAtStart = countJsonlFiles(ws.pDir);
  const createdIds = [];
  for (let i = 1; i <= 15; i += 1) {
    const r = await srv.api('POST', '/api/side-branches', { parentSessionId: capParent.sid, projectHash: ws.hash, title: `配额支线-${i}` });
    assert.equal(r.status, 200, `本机第 ${i} 条顺序创建绝不应误撞频控，实际 ${r.status}: ${r.text}`);
    createdIds.push(r.json.sessionId);
  }

  // 并发发起 8 条（排队等待深度上限 8），仅余 5 个名额 -> 精确 5 成功 + 3 个 429 SIDE_BRANCH_LIMIT_REACHED
  const burst = await Promise.all(
    Array.from({ length: 8 }, (_, idx) => srv.api('POST', '/api/side-branches', {
      parentSessionId: capParent.sid,
      projectHash: ws.hash,
      title: `并发支线-${idx + 1}`,
    })),
  );
  const okBurst = burst.filter((r) => r.status === 200);
  const limitBurst = burst.filter((r) => r.status === 429 && r.json?.code === 'SIDE_BRANCH_LIMIT_REACHED');
  assert.equal(okBurst.length, 5, `并发预占下恰好应有 5 条成功，实际 ${okBurst.length}，状态分布=${JSON.stringify(burst.map((x) => [x.status, x.json?.code]))}`);
  assert.equal(limitBurst.length, 3, `其余 3 条须稳定返 429 SIDE_BRANCH_LIMIT_REACHED`);
  for (const r of okBurst) createdIds.push(r.json.sessionId);

  // 第 21 条稳定返 429 SIDE_BRANCH_LIMIT_REACHED，且目录下精确只有 20 个新支线文件（无孤儿文件）
  const r21 = await srv.api('POST', '/api/side-branches', { parentSessionId: capParent.sid, projectHash: ws.hash, title: '第21条超限' });
  assert.equal(r21.status, 429, `第 21 条应返 429，实际 ${r21.status}: ${r21.text}`);
  assert.equal(r21.json?.code, 'SIDE_BRANCH_LIMIT_REACHED');

  const listedCap = await srv.api('GET', `/api/side-branches?parentSessionId=${encodeURIComponent(capParent.sid)}`);
  assert.equal(Object.keys(listedCap.json?.branches || {}).length, 20, '该主会话已登记支线数须精确为 20');
  assert.equal(countJsonlFiles(ws.pDir) - filesAtStart, 20, '超限拒绝不得残留任何孤儿 .jsonl 文件');

  // 删除 1 条支线后配额立即释放，可再建 1 条
  const delOne = await srv.api('DELETE', `/api/sessions/${createdIds[0]}?projectHash=${encodeURIComponent(ws.hash)}`);
  assert.equal(delOne.status, 200);
  const rAfterDel = await srv.api('POST', '/api/side-branches', { parentSessionId: capParent.sid, projectHash: ws.hash, title: '释放配额后新建' });
  assert.equal(rAfterDel.status, 200, `删除支线后配额应立即释放，实际 ${rAfterDel.status}: ${rAfterDel.text}`);
});

test('T06 [B06] 防套娃单层扁平化与归平权限下界、失联根父自动解绑升格与已归档根父 409 拦截', async () => {
  const ws = srv.createWorkspace('b06');

  // ① 主会话 A（放任档）-> 支线 B（切为非放任档并追加新对话）-> 从 B 再开支线 C
  const parentA = srv.seedSession(ws, { title: 'B06顶层主会话A' });
  assert.equal((await srv.api('PUT', '/api/prefs/session-sync', { kind: 'permissionMode', sessionId: parentA.sid, value: 'bypassPermissions' })).status, 200);

  const bRes = await srv.api('POST', '/api/side-branches', { parentSessionId: parentA.sid, projectHash: ws.hash, title: 'B06支线B' });
  assert.equal(bRes.status, 200);
  const sidB = bRes.json.sessionId;
  assert.equal(bRes.json.maxPermissionClass, 'permissive', '放任档主会话派生的 B 初始上限应为 permissive');

  // 将 B 收紧为非放任档 default 并在 B 内新增一轮追问
  assert.equal((await srv.api('POST', '/api/chat/permission-mode', { sessionId: sidB, mode: 'default' })).status, 200);
  assert.equal((await srv.api('PUT', '/api/prefs/session-sync', { kind: 'permissionMode', sessionId: sidB, value: 'default' })).status, 200);
  await srv.sendAndWaitDone({ sessionId: sidB, cwd: ws.cwd, prompt: 'B06_EXTRA_FROM_B', permissionMode: 'default' });

  const cRes = await srv.api('POST', '/api/side-branches', { parentSessionId: sidB, projectHash: ws.hash, title: 'B06归平支线C' });
  assert.equal(cRes.status, 200, `从支线 B 创建支线 C 应返 200: ${cRes.text}`);
  assert.equal(cRes.json.parentSessionId, parentA.sid, 'C 须自动归平至顶层主会话 A 名下');
  assert.equal(cRes.json.forkedFromSessionId, sidB, 'C 的直接来源 forkedFromSessionId 须记录为 B');
  assert.equal(cRes.json.flattenedToRoot, true, '归平至顶层主会话须返回 flattenedToRoot: true');
  assert.equal(cRes.json.maxPermissionClass, 'guarded', 'A 放任但 B 非放任时，C 的权限上限须取最严一档 guarded');

  const cMsgs = await srv.api('GET', `/api/sessions/${cRes.json.sessionId}/messages?projectHash=${encodeURIComponent(ws.hash)}`);
  assert.ok(flattenText(Array.isArray(cMsgs.json) ? cMsgs.json : (cMsgs.json?.messages || [])).includes('B06_EXTRA_FROM_B'), 'C 须完整继承 B 的最新对话上下文');

  // ② 顶层主会话 A_arch 已归档 -> 从其支线 B_arch 创建新支线拒返 409 PARENT_ARCHIVED
  const parentArch = srv.seedSession(ws, { title: 'B06待归档根父' });
  const bArchRes = await srv.api('POST', '/api/side-branches', { parentSessionId: parentArch.sid, projectHash: ws.hash, title: 'B06归档父之支线' });
  assert.equal(bArchRes.status, 200);
  fs.writeFileSync(path.join(ws.pDir, `${parentArch.sid}.jsonl.archived`), '');

  const cArchRes = await srv.api('POST', '/api/side-branches', { parentSessionId: bArchRes.json.sessionId, projectHash: ws.hash });
  assert.equal(cArchRes.status, 409, `根父已归档时从其支线再开支线须返 409，实际 ${cArchRes.status}: ${cArchRes.text}`);
  assert.equal(cArchRes.json?.code, 'PARENT_ARCHIVED');

  // ③ 顶层主会话 A_gone 在磁盘消失 -> 从其支线 B_gone 创建 C_gone：自动解绑 B_gone 并使 C_gone 挂于 B_gone 下
  const parentGone = srv.seedSession(ws, { title: 'B06将消失根父' });
  const bGoneRes = await srv.api('POST', '/api/side-branches', { parentSessionId: parentGone.sid, projectHash: ws.hash, title: 'B06失联父之支线' });
  assert.equal(bGoneRes.status, 200);
  const sidBGone = bGoneRes.json.sessionId;
  fs.unlinkSync(parentGone.file);

  const cGoneRes = await srv.api('POST', '/api/side-branches', { parentSessionId: sidBGone, projectHash: ws.hash, title: 'B06升格后新支线' });
  assert.equal(cGoneRes.status, 200, `根父磁盘消失后从 B 创建 C 应返 200: ${cGoneRes.text}`);
  assert.equal(cGoneRes.json.parentSessionId, sidBGone, '根父消失时 C 须挂于升格后的 B 名下');
  assert.equal(cGoneRes.json.flattenedToRoot, false);

  const allBranches = await srv.api('GET', `/api/side-branches?projectHash=${encodeURIComponent(ws.hash)}`);
  assert.equal(allBranches.json?.branches?.[sidBGone], undefined, '根父消失后原支线 B 的支线映射须已自动移除（升格为顶层）');
  assert.equal(allBranches.json?.branches?.[cGoneRes.json.sessionId]?.parentSessionId, sidBGone);
});
