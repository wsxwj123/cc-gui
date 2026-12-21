// r253-pure-decode-tps 黑盒验收（二）：历史解析（R251-1）、异常安全、旁路文件持久化/权限/防越权/容错/清理/分叉与容量上限（行为 14–16、18–22，共 8 条）。
// 严禁导入任何 server/ 或 client/ 内部模块，仅通过公开 HTTP/SSE 与旁路文件系统观测。
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import {
  seedSession, createWorkspace, transcriptPath, sidecarPath, turnMetricsDir, guiConfigDir,
  baseRecFields, writeJsonl, appendJsonl, uniqueTag, uuidV4, DEFAULT_MODEL, BASE_USAGE,
} from './helpers/fixtures.mjs';
import {
  sleep, getMessages, deleteSession, forkSession, startChat, stopChat, readChatStream, runChatTurn,
  expectTurnMetricsShape, expectNoPrivateFields,
} from './helpers/runtime.mjs';

const UUID_JSON_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/;

test('T14 空回合及连续无回复提问后不污染上一轮耗时（R251-1）', async () => {
  // (a) 回合 1（有效回答，耗时 1000ms）-> 提问 2 -> 空助手记录（无可见内容）-> 提问 3 -> 系统耗时 4500ms
  const wsA = createWorkspace(uniqueTag('t14a'));
  const sidA = uuidV4();
  const baseA = baseRecFields(wsA.cwd, sidA);
  const t0 = Date.now() - 30_000;
  const iso = (ms) => new Date(t0 + ms).toISOString();
  const u1 = uuidV4(); const a1 = uuidV4(); const d1 = uuidV4();
  const u2 = uuidV4(); const aEmpty = uuidV4(); const u3 = uuidV4(); const d3 = uuidV4();
  writeJsonl(transcriptPath(wsA, sidA), [
    { type: 'summary', summary: 'T14a 空助手回合', leafUuid: d3 },
    { ...baseA, parentUuid: null, type: 'user', isMeta: false, message: { role: 'user', content: '提问 1' }, uuid: u1, timestamp: iso(0) },
    { ...baseA, parentUuid: u1, type: 'assistant', uuid: a1, timestamp: iso(800), message: { id: 'msg_t14a_1', type: 'message', role: 'assistant', model: DEFAULT_MODEL, content: [{ type: 'text', text: '有效回答 1' }], stop_reason: 'end_turn', usage: BASE_USAGE } },
    { ...baseA, parentUuid: a1, type: 'system', subtype: 'turn_duration', durationMs: 1000, isMeta: false, uuid: d1, timestamp: iso(1000) },
    { ...baseA, parentUuid: d1, type: 'user', isMeta: false, message: { role: 'user', content: '提问 2' }, uuid: u2, timestamp: iso(2000) },
    { ...baseA, parentUuid: u2, type: 'assistant', uuid: aEmpty, timestamp: iso(2500), message: { id: 'msg_t14a_empty', type: 'message', role: 'assistant', model: DEFAULT_MODEL, content: [], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 0 } } },
    { ...baseA, parentUuid: aEmpty, type: 'user', isMeta: false, message: { role: 'user', content: '提问 3' }, uuid: u3, timestamp: iso(3000) },
    { ...baseA, parentUuid: u3, type: 'system', subtype: 'turn_duration', durationMs: 4500, isMeta: false, uuid: d3, timestamp: iso(7500) },
  ]);

  const resA = await getMessages(sidA, wsA.hash);
  expect(resA.status, `T14a 应返回 200: ${resA.text.slice(0, 200)}`).toBe(200);
  expectNoPrivateFields(resA.json?.messages, 'T14a');
  const turnsA = (resA.json?.messages || []).filter((m) => m.type === 'turn');
  expect(turnsA.length, 'T14a: 应仅有 1 个有效回答回合').toBe(1);
  expect(turnsA[0].durationMs, `T14a: 回合 1 durationMs 应保持 1000，不得误累加为 5500（实际 ${turnsA[0].durationMs}）`).toBe(1000);

  // (b) 回合 1（有效回答，耗时 1000ms）-> 提问 2（无助手记录）-> 提问 3 -> 系统耗时 4500ms
  const wsB = createWorkspace(uniqueTag('t14b'));
  const sidB = uuidV4();
  const baseB = baseRecFields(wsB.cwd, sidB);
  const bu1 = uuidV4(); const ba1 = uuidV4(); const bd1 = uuidV4();
  const bu2 = uuidV4(); const bu3 = uuidV4(); const bd3 = uuidV4();
  writeJsonl(transcriptPath(wsB, sidB), [
    { type: 'summary', summary: 'T14b 连续无回复提问', leafUuid: bd3 },
    { ...baseB, parentUuid: null, type: 'user', isMeta: false, message: { role: 'user', content: '提问 1' }, uuid: bu1, timestamp: iso(0) },
    { ...baseB, parentUuid: bu1, type: 'assistant', uuid: ba1, timestamp: iso(800), message: { id: 'msg_t14b_1', type: 'message', role: 'assistant', model: DEFAULT_MODEL, content: [{ type: 'text', text: '有效回答 1' }], stop_reason: 'end_turn', usage: BASE_USAGE } },
    { ...baseB, parentUuid: ba1, type: 'system', subtype: 'turn_duration', durationMs: 1000, isMeta: false, uuid: bd1, timestamp: iso(1000) },
    { ...baseB, parentUuid: bd1, type: 'user', isMeta: false, message: { role: 'user', content: '提问 2' }, uuid: bu2, timestamp: iso(2000) },
    { ...baseB, parentUuid: bu2, type: 'user', isMeta: false, message: { role: 'user', content: '提问 3' }, uuid: bu3, timestamp: iso(3000) },
    { ...baseB, parentUuid: bu3, type: 'system', subtype: 'turn_duration', durationMs: 4500, isMeta: false, uuid: bd3, timestamp: iso(7500) },
  ]);

  const resB = await getMessages(sidB, wsB.hash);
  expect(resB.status, `T14b 应返回 200: ${resB.text.slice(0, 200)}`).toBe(200);
  expectNoPrivateFields(resB.json?.messages, 'T14b');
  const turnsB = (resB.json?.messages || []).filter((m) => m.type === 'turn');
  expect(turnsB.length, 'T14b: 应仅有 1 个有效回答回合').toBe(1);
  expect(turnsB[0].durationMs, `T14b: 回合 1 durationMs 应保持 1000，不得误累加为 5500（实际 ${turnsB[0].durationMs}）`).toBe(1000);
});

test('T15 有效回合落盘后紧跟系统耗时仍正常生效：回合 1 durationMs 与 turnMetrics.turnDurationMs 同步为 3500，回合 2 为 700', async () => {
  const ws = createWorkspace(uniqueTag('t15'));
  const sid = uuidV4();
  // 先通过真实对话跑出回合 1（产生真实旁路记录，但 fake-claude 跳过写 turn_duration）
  const r1 = await runChatTurn({
    sessionId: sid,
    cwd: ws.cwd,
    prompt: '[[r253:skip-duration-turn]] T15 回合 1',
  });
  expect(r1.lastTurnMetrics, 'T15: 回合 1 应产出有效 turn_metrics').toBeTruthy();

  // 向磁盘会话文件追加：提问 2 -> turn_duration 3200 -> turn_duration 300 -> 回合 2(有效回答) -> turn_duration 700
  const base = baseRecFields(ws.cwd, sid);
  const now = Date.now();
  const iso = (d) => new Date(now + d).toISOString();
  const u2 = uuidV4(); const d1a = uuidV4(); const d1b = uuidV4(); const a2 = uuidV4(); const d2 = uuidV4();
  appendJsonl(transcriptPath(ws, sid), [
    { ...base, parentUuid: null, type: 'user', isMeta: false, message: { role: 'user', content: 'T15 提问 2' }, uuid: u2, timestamp: iso(10) },
    { ...base, parentUuid: u2, type: 'system', subtype: 'turn_duration', durationMs: 3200, isMeta: false, uuid: d1a, timestamp: iso(20) },
    { ...base, parentUuid: d1a, type: 'system', subtype: 'turn_duration', durationMs: 300, isMeta: false, uuid: d1b, timestamp: iso(30) },
    { ...base, parentUuid: d1b, type: 'assistant', uuid: a2, timestamp: iso(400), message: { id: 'msg_t15_r2', type: 'message', role: 'assistant', model: DEFAULT_MODEL, content: [{ type: 'text', text: 'T15 回合 2 回答' }], stop_reason: 'end_turn', usage: BASE_USAGE } },
    { ...base, parentUuid: a2, type: 'system', subtype: 'turn_duration', durationMs: 700, isMeta: false, uuid: d2, timestamp: iso(700) },
  ]);

  const hist = await getMessages(sid, ws.hash);
  expect(hist.status, `T15 读历史应 200: ${hist.text.slice(0, 200)}`).toBe(200);
  expectNoPrivateFields(hist.json?.messages, 'T15');
  const turns = (hist.json?.messages || []).filter((m) => m.type === 'turn');
  expect(turns.length, 'T15: 应有 2 个有效回合').toBe(2);
  expect(turns[0].durationMs, 'T15: 回合 1 的 durationMs 应为 3200 + 300 = 3500').toBe(3500);
  expectTurnMetricsShape(turns[0].turnMetrics, 'T15.turn1.turnMetrics');
  expect(turns[0].turnMetrics.turnDurationMs, 'T15: 回合 1 的 turnMetrics.turnDurationMs 应同步为 3500').toBe(3500);
  expect(turns[1].durationMs, 'T15: 回合 2 的 durationMs 应为 700').toBe(700);
});

test('T16 中途停止、纯压缩与报错安全处理：均不下发 turn_metrics、不写脏旁路、无 NaN/Infinity', async () => {
  // (a) 零输出中途停止
  const wsA = createWorkspace(uniqueTag('t16a'));
  const sidA = uuidV4();
  const chatA = await startChat({ sessionId: sidA, cwd: wsA.cwd, prompt: '[[r253:hang-zero-output]] T16a 零输出中断' });
  expect(chatA.status).toBe(200);
  let stopped = false;
  const eventsA = await readChatStream(chatA.json.pid, {
    timeoutMs: 15_000,
    onEvent(ev) {
      if (!stopped && ev.type === 'stream_event') {
        stopped = true;
        void stopChat(chatA.json.pid);
      }
    },
  });
  expect(eventsA.filter((e) => e.type === 'turn_metrics'), 'T16a: 零输出中断不应下发 turn_metrics').toEqual([]);
  expect(fs.existsSync(sidecarPath(sidA)), 'T16a: 零输出中断不应写入脏旁路文件').toBe(false);

  // (b) 上游返回报错
  const wsB = createWorkspace(uniqueTag('t16b'));
  const sidB = uuidV4();
  const resB = await runChatTurn({ sessionId: sidB, cwd: wsB.cwd, prompt: '[[r253:upstream-error]] T16b 报错回合' });
  expect(resB.turnMetricsEvents, 'T16b: 纯报错回合不应下发 turn_metrics').toEqual([]);
  expect(fs.existsSync(sidecarPath(sidB)), 'T16b: 纯报错回合不应写入脏旁路文件').toBe(false);

  // (c) 纯手动上下文压缩 /compact
  const ctxC = seedSession(uniqueTag('t16c'));
  const resC = await runChatTurn({ sessionId: ctxC.sid, cwd: ctxC.cwd, prompt: '/compact' });
  expect(resC.turnMetricsEvents, 'T16c: 纯手动 /compact 不应下发 turn_metrics').toEqual([]);
  expect(fs.existsSync(sidecarPath(ctxC.sid)), 'T16c: 纯手动 /compact 不应写入脏旁路文件').toBe(false);
  const histC = await getMessages(ctxC.sid, ctxC.hash);
  expect(histC.status).toBe(200);
  expect(JSON.stringify(histC.json)).not.toMatch(/NaN|Infinity/);
});

test('T18 旁路文件权限、原子写与大小写归一：0700/0600、无残留临时文件、不含敏感文本、大写 UUID 可命中', async () => {
  const ws = createWorkspace(uniqueTag('t18'));
  const lowerSid = uuidV4().toLowerCase();
  const upperSid = lowerSid.toUpperCase();
  const secretToken = 'sk-secret-r253-must-not-leak';
  const promptBody = `[[r253:secret-check]] R253_SECRET_PROMPT_BODY_9911 ${secretToken}`;

  const { lastTurnMetrics } = await runChatTurn({
    sessionId: lowerSid,
    cwd: ws.cwd,
    prompt: promptBody,
  });
  expectTurnMetricsShape(lastTurnMetrics?.turnMetrics, 'T18.sse');

  const dir = turnMetricsDir();
  const file = sidecarPath(lowerSid);
  expect(fs.existsSync(dir), 'T18: 旁路目录应已创建').toBe(true);
  expect(fs.existsSync(file), `T18: 旁路文件应以小写 UUID 落盘: ${file}`).toBe(true);

  if (process.platform !== 'win32') {
    expect((fs.statSync(dir).mode & 0o777).toString(8), 'T18: 旁路目录权限应为 0700').toBe('700');
    expect((fs.statSync(file).mode & 0o777).toString(8), 'T18: 旁路文件权限应为 0600').toBe('600');
  }

  // 目录内不应残留任何临时文件
  const leftover = fs.readdirSync(dir).filter((f) => /\.tmp|temp|\.\d+/.test(f) && !UUID_JSON_RE.test(f));
  expect(leftover, `T18: 不应残留临时文件（实际 ${JSON.stringify(leftover)}）`).toEqual([]);

  const raw = fs.readFileSync(file, 'utf8');
  expect(() => JSON.parse(raw), 'T18: 旁路文件应为完整合法 JSON').not.toThrow();
  expect(raw, 'T18: 旁路文件不得包含用户提示词正文').not.toContain('R253_SECRET_PROMPT_BODY_9911');
  expect(raw, 'T18: 旁路文件不得包含助手回复正文').not.toContain('R253_SECRET_REPLY_BODY_8822');
  expect(raw, 'T18: 旁路文件不得包含密钥/令牌').not.toContain(secretToken);
  expect(raw, 'T18: 旁路文件不得包含工作区绝对路径').not.toContain(ws.cwd);

  // 传入大写同 UUID 读历史仍应命中同一份旁路数据
  const histLower = await getMessages(lowerSid, ws.hash);
  const histUpper = await getMessages(upperSid, ws.hash);
  expect(histLower.status).toBe(200);
  expect(histUpper.status, `T18: 大写 UUID 读历史应返回 200: ${histUpper.text.slice(0, 200)}`).toBe(200);
  const tmLower = (histLower.json?.messages || []).find((m) => m.type === 'turn')?.turnMetrics;
  const tmUpper = (histUpper.json?.messages || []).find((m) => m.type === 'turn')?.turnMetrics;
  expectTurnMetricsShape(tmLower, 'T18.lower');
  expect(tmUpper, 'T18: 大写 UUID 读取历史应命中完全一致的旁路 turnMetrics').toEqual(tmLower);
});

test('T19 非法 sessionId、符号链接与超大文件防越权：拒绝跟随/越界、均安全降级不崩溃', async () => {
  // 先生成一个真实的合法旁路样本文件，供软链目标和越界哨兵验证
  const sampleCtx = seedSession(uniqueTag('t19src'));
  const sampleRes = await runChatTurn({
    sessionId: sampleCtx.sid,
    cwd: sampleCtx.cwd,
    prompt: '[[r253:custom:200:600:90]] T19 样本',
  });
  expect(sampleRes.lastTurnMetrics, 'T19 前置: 样本应产出旁路文件').toBeTruthy();
  const sampleSidecar = sidecarPath(sampleCtx.sid);
  expect(fs.existsSync(sampleSidecar), 'T19 前置: 样本旁路文件存在').toBe(true);
  const sampleContent = fs.readFileSync(sampleSidecar, 'utf8');

  // 哨兵文件放在旁路目录之外的 .claude-gui/r253-sentinel.json
  const sentinelPath = path.join(guiConfigDir(), 'r253-sentinel.json');
  fs.writeFileSync(sentinelPath, sampleContent, 'utf8');

  // (a) 非法 sessionId 传入读历史、分叉、删除接口
  const badIds = ['../r253-sentinel', '..%2Fr253-sentinel', 'foo/bar', 'abc\ndef', 'not-a-valid-uuid'];
  for (const bad of badIds) {
    const g = await getMessages(bad, sampleCtx.hash);
    expect(g.status, `T19a: GET 非法 sessionId(${JSON.stringify(bad)}) 不得 500`).toBeLessThan(500);
    const d = await deleteSession(bad, sampleCtx.hash);
    expect(d.status, `T19a: DELETE 非法 sessionId(${JSON.stringify(bad)}) 不得 500`).toBeLessThan(500);
    const f = await forkSession({ sessionId: bad, projectHash: sampleCtx.hash });
    expect(f.status, `T19a: FORK 非法 sessionId(${JSON.stringify(bad)}) 不得 500`).toBeLessThan(500);
  }
  expect(fs.existsSync(sentinelPath), 'T19a: 旁路目录外的哨兵文件不得被删除').toBe(true);
  expect(fs.readFileSync(sentinelPath, 'utf8'), 'T19a: 哨兵文件内容不得被改写').toBe(sampleContent);

  // (b) 符号链接防护：同名符号链接指向外部合法旁路 JSON
  const symCtx = seedSession(uniqueTag('t19sym'), { durationMs: 2000 });
  const symLinkPath = sidecarPath(symCtx.sid);
  fs.mkdirSync(turnMetricsDir(), { recursive: true });
  fs.symlinkSync(sentinelPath, symLinkPath);

  const symHist = await getMessages(symCtx.sid, symCtx.hash);
  expect(symHist.status, 'T19b: 符号链接旁路文件读历史应安全返回 200').toBe(200);
  const symTurn = (symHist.json?.messages || []).find((m) => m.type === 'turn');
  expect(symTurn?.turnMetrics, 'T19b: 必须拒绝跟随符号链接，turnMetrics 应为 undefined').toBeUndefined();

  const symFork = await forkSession({ sessionId: symCtx.sid, projectHash: symCtx.hash });
  expect(symFork.status, 'T19b: 分叉含符号链接旁路的会话应安全返回 200').toBe(200);
  const forkedSid = symFork.json?.newSessionId;
  expect(forkedSid).toBeTruthy();
  const symForkHist = await getMessages(forkedSid, symCtx.hash);
  expect(symForkHist.status).toBe(200);
  expect((symForkHist.json?.messages || []).find((m) => m.type === 'turn')?.turnMetrics, 'T19b: 分叉不应复制软链目标旁路数据').toBeUndefined();

  // (c) 超大文件防护（>512KB）
  const bigCtx = seedSession(uniqueTag('t19big'), { durationMs: 2000 });
  const bigPath = sidecarPath(bigCtx.sid);
  const bigJsonObj = JSON.parse(sampleContent);
  bigJsonObj._padding = 'x'.repeat(540 * 1024);
  fs.writeFileSync(bigPath, JSON.stringify(bigJsonObj), 'utf8');
  expect(fs.statSync(bigPath).size, 'T19c 前置: 文件体积应超过 512KB').toBeGreaterThan(512 * 1024);

  const bigHist = await getMessages(bigCtx.sid, bigCtx.hash);
  expect(bigHist.status, 'T19c: 超大旁路文件读历史应安全返回 200').toBe(200);
  expect((bigHist.json?.messages || []).find((m) => m.type === 'turn')?.turnMetrics, 'T19c: 应忽略超过 512KB 的旁路文件').toBeUndefined();

  const bigFork = await forkSession({ sessionId: bigCtx.sid, projectHash: bigCtx.hash });
  expect(bigFork.status, 'T19c: 分叉含超大旁路文件的会话应安全返回 200').toBe(200);
  const bigForkHist = await getMessages(bigFork.json.newSessionId, bigCtx.hash);
  expect((bigForkHist.json?.messages || []).find((m) => m.type === 'turn')?.turnMetrics, 'T19c: 分叉不应拷贝超大旁路文件').toBeUndefined();

  // 清理本用例放置的哨兵与异常测试文件
  try { fs.unlinkSync(symLinkPath); } catch { /* 忽略 */ }
  try { fs.unlinkSync(bigPath); } catch { /* 忽略 */ }
  try { fs.unlinkSync(sentinelPath); } catch { /* 忽略 */ }
});

test('T20 旁路文件损坏容错：截断非法 JSON 后读历史返回 200 并无感降级回落整轮口径', async () => {
  const ctx = seedSession(uniqueTag('t20'));
  const res = await runChatTurn({
    sessionId: ctx.sid,
    cwd: ctx.cwd,
    prompt: '[[r253:custom:300:700:100]] T20 损坏容错',
  });
  expect(res.lastTurnMetrics, 'T20 前置: 正常回合应有 turnMetrics').toBeTruthy();

  const before = await getMessages(ctx.sid, ctx.hash);
  const turnsBefore = (before.json?.messages || []).filter((m) => m.type === 'turn');
  expect(turnsBefore[turnsBefore.length - 1]?.turnMetrics?.mode, 'T20 前置: 破坏前读盘应命中 stream 旁路').toBe('stream');

  // 改写旁路文件为截断的非法 JSON
  const file = sidecarPath(ctx.sid);
  expect(fs.existsSync(file)).toBe(true);
  fs.writeFileSync(file, '{"version":1,"steps":[{"tps":99.1,"broken":', 'utf8');

  const after = await getMessages(ctx.sid, ctx.hash);
  expect(after.status, `T20: 旁路损坏后读历史应返回 200: ${after.text.slice(0, 200)}`).toBe(200);
  const turnsAfter = (after.json?.messages || []).filter((m) => m.type === 'turn');
  const lastTurn = turnsAfter[turnsAfter.length - 1];
  expect(lastTurn, 'T20: 回合主体应完整保留').toBeTruthy();
  expect(lastTurn.turnMetrics, 'T20: 旁路损坏后 turnMetrics 应被忽略（undefined）').toBeUndefined();
  expect(lastTurn.durationMs, 'T20: 原有 durationMs 应保留以供整轮口径降级').toBeGreaterThan(0);
  expect(lastTurn.usage?.output_tokens, 'T20: 原有 usage.output_tokens 应保留').toBe(100);
});

test('T21 删会话联动清理旁路文件：有旁路则同步删除，无旁路亦正常返回 200', async () => {
  // (a) 有旁路文件的会话
  const ctx1 = seedSession(uniqueTag('t21a'));
  await runChatTurn({ sessionId: ctx1.sid, cwd: ctx1.cwd, prompt: '[[r253:custom:200:500:60]] T21a 删会话' });
  const file1 = sidecarPath(ctx1.sid);
  expect(fs.existsSync(file1), 'T21a 前置: 旁路文件应存在').toBe(true);

  const del1 = await deleteSession(ctx1.sid, ctx1.hash);
  expect(del1.status, `T21a: DELETE 应返回 200: ${del1.text.slice(0, 200)}`).toBe(200);
  expect(del1.json?.deleted, 'T21a: 响应应含 deleted: true').toBe(true);
  expect(fs.existsSync(file1), 'T21a: 删除会话后对应旁路文件应被同步删除').toBe(false);

  // (b) 旁路文件预先不存在的会话
  const ctx2 = seedSession(uniqueTag('t21b'));
  const file2 = sidecarPath(ctx2.sid);
  expect(fs.existsSync(file2), 'T21b 前置: 旁路文件不存在').toBe(false);
  const del2 = await deleteSession(ctx2.sid, ctx2.hash);
  expect(del2.status, `T21b: 无旁路文件时 DELETE 仍应返回 200: ${del2.text.slice(0, 200)}`).toBe(200);
  expect(del2.json?.deleted, 'T21b: 响应应含 deleted: true').toBe(true);
});

test('T22 分叉会话指标隔离与容量上限（单会话 500 步、全局 500 文件，不误删无关文件）', async () => {
  // (a) 分叉会话隔离
  const src = seedSession(uniqueTag('t22src'));
  const r1 = await runChatTurn({ sessionId: src.sid, cwd: src.cwd, prompt: '[[r253:custom:250:700:100]] T22 源会话第 1 轮' });
  expectTurnMetricsShape(r1.lastTurnMetrics?.turnMetrics, 'T22.src.r1');

  const fk = await forkSession({ sessionId: src.sid, projectHash: src.hash });
  expect(fk.status, `T22: POST /api/fork 应 200: ${fk.text.slice(0, 200)}`).toBe(200);
  const forkSid = fk.json?.newSessionId;
  expect(forkSid && forkSid !== src.sid, 'T22: 分叉应产生新 sessionId').toBe(true);

  const forkHistBefore = await getMessages(forkSid, src.hash);
  expect(forkHistBefore.status).toBe(200);
  const forkTurnsBefore = (forkHistBefore.json?.messages || []).filter((m) => m.type === 'turn');
  const srcHistBefore = await getMessages(src.sid, src.hash);
  const srcTurnsBefore = (srcHistBefore.json?.messages || []).filter((m) => m.type === 'turn');
  expect(forkTurnsBefore[1]?.turnMetrics, 'T22: 分叉后新会话应保留源会话已有回合的纯解码测速').toEqual(srcTurnsBefore[1]?.turnMetrics);

  // 源会话与分叉会话各自继续对话，不同速率互不串扰
  await runChatTurn({ sessionId: src.sid, cwd: src.cwd, prompt: '[[r253:custom:200:1000:40]] T22 源会话慢速第 2 轮' });
  await runChatTurn({ sessionId: forkSid, cwd: src.cwd, prompt: '[[r253:custom:200:1000:220]] T22 分叉会话高速第 2 轮' });

  const srcTurnsAfter = ((await getMessages(src.sid, src.hash)).json?.messages || []).filter((m) => m.type === 'turn');
  const forkTurnsAfter = ((await getMessages(forkSid, src.hash)).json?.messages || []).filter((m) => m.type === 'turn');
  expect(srcTurnsAfter[2]?.turnMetrics?.outputTokens, 'T22: 源会话第 2 轮应独立为 40 tok').toBe(40);
  expect(forkTurnsAfter[2]?.turnMetrics?.outputTokens, 'T22: 分叉会话第 2 轮应独立为 220 tok').toBe(220);
  expect(srcTurnsAfter[1]?.turnMetrics, 'T22: 源会话第 1 轮指标未被破坏').toEqual(srcTurnsBefore[1]?.turnMetrics);
  expect(forkTurnsAfter[1]?.turnMetrics, 'T22: 分叉会话第 1 轮指标未被破坏').toEqual(forkTurnsBefore[1]?.turnMetrics);

  // (b) 单会话 500 步上限验证（基于真实旁路文件结构扩展至 505 步后再追加 1 步触发裁剪，兼容 Array 与 Object 映射）
  const srcFile = sidecarPath(src.sid);
  const parsed = JSON.parse(fs.readFileSync(srcFile, 'utf8'));
  const UUID_EXACT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const UUID_EMBED_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
  const isPlainObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
  const findLargestStepContainer = (obj) => {
    if (Array.isArray(obj)) {
      return { kind: 'array', key: null, count: obj.length, value: obj, hasObjItems: obj.some(isPlainObj) };
    }
    if (!isPlainObj(obj)) return null;
    let best = null;
    const isBetter = (cand, cur) => {
      if (!cur) return true;
      if (cand.hasObjItems !== cur.hasObjItems) return cand.hasObjItems;
      return cand.count > cur.count;
    };
    for (const [k, v] of Object.entries(obj)) {
      if (Array.isArray(v)) {
        const cand = { kind: 'array', key: k, count: v.length, value: v, hasObjItems: v.some(isPlainObj) };
        if (isBetter(cand, best)) best = cand;
      } else if (isPlainObj(v)) {
        const vals = Object.values(v);
        if (vals.length > 0) {
          const cand = { kind: 'object', key: k, count: vals.length, value: v, hasObjItems: vals.some(isPlainObj) };
          if (isBetter(cand, best)) best = cand;
        }
      }
    }
    if (!best || (!best.hasObjItems && Object.values(obj).some(isPlainObj))) {
      const vals = Object.values(obj);
      if (vals.some(isPlainObj)) {
        return { kind: 'object', key: null, count: vals.length, value: obj, hasObjItems: true };
      }
    }
    return best;
  };
  const makeUniqueKey = (sampleKey, i) => {
    const s = String(sampleKey);
    if (UUID_EXACT_RE.test(s)) return uuidV4();
    if (UUID_EMBED_RE.test(s)) return s.replace(UUID_EMBED_RE, uuidV4());
    return `${s}_pad_${i}`;
  };
  const cloneStepWithUniqueIds = (template, i, sampleKey = null, newKey = null) => {
    if (!isPlainObj(template)) return template;
    const copy = { ...template };
    for (const [fk, fv] of Object.entries(copy)) {
      if (typeof fv === 'string') {
        if (sampleKey !== null && newKey !== null && fv === sampleKey) {
          copy[fk] = newKey;
        } else if (UUID_EXACT_RE.test(fv)) {
          copy[fk] = uuidV4();
        } else if (/^(msgId|messageId|id)$/i.test(fk)) {
          copy[fk] = `msg_pad_${i}`;
        }
      } else if (typeof fv === 'number' && Number.isFinite(fv) && /^(ts|at|time|timestamp|recordedAt|createdAt|updatedAt)$/i.test(fk)) {
        copy[fk] = fv - (505 - i) * 1000;
      }
    }
    return copy;
  };

  const stepSlot = findLargestStepContainer(parsed);
  expect(stepSlot && stepSlot.count >= 1, 'T22b 前置: 真实旁路 JSON 应含步骤记录集合（Array 或非空 Object 映射）').toBe(true);
  let inflatedRoot = parsed;
  if (stepSlot.kind === 'array') {
    const templateStep = stepSlot.value.find(isPlainObj) ?? stepSlot.value[0];
    const inflated = [];
    for (let i = 0; i < 505; i += 1) {
      inflated.push(cloneStepWithUniqueIds(templateStep, i));
    }
    if (stepSlot.key === null) inflatedRoot = inflated;
    else parsed[stepSlot.key] = inflated;
  } else {
    const entries = Object.entries(stepSlot.value);
    const [sampleKey, templateStep] = entries.find(([, v]) => isPlainObj(v)) ?? entries[0];
    const inflated = {};
    for (let i = 0; i < 505; i += 1) {
      const k = makeUniqueKey(sampleKey, i);
      inflated[k] = cloneStepWithUniqueIds(templateStep, i, sampleKey, k);
    }
    if (stepSlot.key === null) inflatedRoot = inflated;
    else parsed[stepSlot.key] = inflated;
  }
  fs.writeFileSync(srcFile, JSON.stringify(inflatedRoot), 'utf8');
  expect(fs.statSync(srcFile).size, 'T22b 前置: 扩展后体积应保持 < 512KB 以免触发超大文件忽略').toBeLessThan(500 * 1024);

  await runChatTurn({ sessionId: src.sid, cwd: src.cwd, prompt: '[[r253:custom:150:400:75]] T22b 触发单会话 500 步裁剪' });
  const afterTrim = JSON.parse(fs.readFileSync(srcFile, 'utf8'));
  const trimmedContainer = stepSlot.key === null
    ? findLargestStepContainer(afterTrim)
    : (Array.isArray(afterTrim?.[stepSlot.key])
      ? { count: afterTrim[stepSlot.key].length }
      : (isPlainObj(afterTrim?.[stepSlot.key])
        ? { count: Object.keys(afterTrim[stepSlot.key]).length }
        : findLargestStepContainer(afterTrim)));
  expect(trimmedContainer, 'T22b: 裁剪后旁路 JSON 仍应含步骤记录集合').toBeTruthy();
  expect(trimmedContainer.count, `T22b: 单会话步骤集合应裁剪至 <= 500（实际 ${trimmedContainer.count}）`).toBeLessThanOrEqual(500);
  expect(trimmedContainer.count, 'T22b: 裁剪后仍保留最近记录').toBeGreaterThanOrEqual(1);

  // (c) 全局 500 会话文件上限 + 非白名单无关文件保护
  const dir = turnMetricsDir();
  const unrelatedTxt = path.join(dir, 'README-keep.txt');
  const unrelatedJson = path.join(dir, 'custom-keep-note.json');
  fs.writeFileSync(unrelatedTxt, 'keep-me-txt', 'utf8');
  fs.writeFileSync(unrelatedJson, '{"keep":true}', 'utf8');

  // 补齐到超过 500 个标准小写 UUID 旁路文件，给最早的 2 个设置最旧 mtime
  const existingUuidFiles = fs.readdirSync(dir).filter((f) => UUID_JSON_RE.test(f));
  const need = Math.max(0, 502 - existingUuidFiles.length);
  const createdOldIds = [];
  const baseSec = Math.floor(Date.now() / 1000) - 200_000;
  for (let i = 0; i < need; i += 1) {
    const id = uuidV4().toLowerCase();
    const p = path.join(dir, `${id}.json`);
    fs.writeFileSync(p, '{"version":1,"steps":[]}', 'utf8');
    const ts = baseSec + i * 10;
    fs.utimesSync(p, ts, ts);
    createdOldIds.push(id);
  }
  const oldestTwo = createdOldIds.slice(0, 2);

  // 触发一次新会话旁路写入，执行全局淘汰
  const triggerCtx = seedSession(uniqueTag('t22cap'));
  await runChatTurn({ sessionId: triggerCtx.sid, cwd: triggerCtx.cwd, prompt: '[[r253:custom:150:400:65]] T22c 触发全局 500 上限淘汰' });
  await sleep(200);

  const afterFiles = fs.readdirSync(dir);
  const validUuidFiles = afterFiles.filter((f) => UUID_JSON_RE.test(f));
  expect(validUuidFiles.length, `T22c: 全局合法会话旁路文件数应 <= 500（实际 ${validUuidFiles.length}）`).toBeLessThanOrEqual(500);
  expect(fs.existsSync(sidecarPath(triggerCtx.sid)), 'T22c: 最新写入的会话旁路文件应保留').toBe(true);
  for (const oldId of oldestTwo) {
    expect(fs.existsSync(path.join(dir, `${oldId}.json`)), `T22c: 最旧会话旁路文件 ${oldId} 应已被淘汰`).toBe(false);
  }
  expect(fs.existsSync(unrelatedTxt) && fs.readFileSync(unrelatedTxt, 'utf8') === 'keep-me-txt', 'T22c: 非白名单无关文件 README-keep.txt 必须完好保留').toBe(true);
  expect(fs.existsSync(unrelatedJson) && fs.readFileSync(unrelatedJson, 'utf8') === '{"keep":true}', 'T22c: 非白名单无关文件 custom-keep-note.json 必须完好保留').toBe(true);

  // 清理本用例创建的无关测试文件与多余填充文件
  try { fs.unlinkSync(unrelatedTxt); } catch { /* 忽略 */ }
  try { fs.unlinkSync(unrelatedJson); } catch { /* 忽略 */ }
});
