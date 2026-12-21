#!/usr/bin/env node
// 每轮会话底部 tok/s 串成同一个值 / 耗时失真 的单测(追加问题,并入本轮)。
// A. client/src/utils/tokenRate.js:lookupTurnRate 优先磁盘回合自身 durationMs + usage.output_tokens
//    (本地未落盘回合用 tokensPerSec),仅当回合缺失 durationMs 时才回退 rateCache;history 不再被重接缓存覆写。
// B. App.jsx 源码锚:本流单独维护 streamOwnUuids;rememberTurnRate 只写本次流新收到的 uuid,不展开 roundUuidsRef;
//    reattach 未拿到真实 resultDurationMs 时不拿残缺计时写速率缓存。
// C. server/services/session-reader.js:同回合多条 turn_duration 累加;_durFromSystem 不外泄;
//    flushTurn 之后紧跟的真实 turn_duration 覆盖时间戳推算值;tool_result 不污染 lastPromptTsMs。
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeTokenRate, formatTokenRate, rememberTurnRate, lookupTurnRate } from '../../client/src/utils/tokenRate.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');

let pass = 0; const fails = [];
const check = (name, fn) => {
  try { fn(); pass += 1; console.log('  ok  ' + name); }
  catch (e) { fails.push(name + ': ' + e.message); console.log('  FAIL ' + name + '\n       ' + e.message); }
};
const checkAsync = async (name, fn) => {
  try { await fn(); pass += 1; console.log('  ok  ' + name); }
  catch (e) { fails.push(name + ': ' + e.message); console.log('  FAIL ' + name + '\n       ' + e.message); }
};

// ── A. tokenRate 查找优先级 ─────────────────────────────────────────
check('A1 lookupTurnRate 优先用磁盘回合自身 durationMs + usage.output_tokens,不被 rateCache 覆写', () => {
  rememberTurnRate(['hist-u1', 'hist-u2', 'hist-u3'], 226);
  const t1 = { uuid: 'hist-u1', durationMs: 2000, usage: { output_tokens: 300 } };
  const t2 = { uuid: 'hist-u2', durationMs: 1000, usage: { output_tokens: 500 } };
  const t3 = { uuid: 'hist-u3', durationMs: 4000, usage: { output_tokens: 200 } };
  assert.equal(lookupTurnRate(t1), 150, '300/2s=150,不是缓存里的 226');
  assert.equal(lookupTurnRate(t2), 500, '500/1s=500,不是缓存里的 226');
  assert.equal(lookupTurnRate(t3), 50, '200/4s=50,不是缓存里的 226');
  assert.equal(formatTokenRate(lookupTurnRate(t1)), '150 tok/s');
  assert.equal(formatTokenRate(lookupTurnRate(t3)), '50.0 tok/s');
});

check('A2 缺 durationMs 才回退 rateCache;本地未落盘用 tokensPerSec;带 durationMs 时不回退缓存', () => {
  rememberTurnRate(['only-u1', 'src-u1'], 88);
  assert.equal(lookupTurnRate({ uuid: 'only-u1' }), 88, '没有 durationMs 的历史回合仍可回退 rateCache');
  assert.equal(lookupTurnRate({ uuid: 'no-cache' }), null, '无任何来源返回 null');
  assert.equal(lookupTurnRate({ uuid: 'local-1', tokensPerSec: 42.5 }), 42.5, '本地未落盘回合用 tokensPerSec');
  assert.equal(lookupTurnRate({ srcUuids: ['src-u1'] }), 88, 'srcUuids 回退仍可用');
  assert.equal(lookupTurnRate({ uuid: 'only-u1', durationMs: 2000, usage: { output_tokens: 300 }, tokensPerSec: 99 }), 150,
    '同时有 durationMs 与 tokensPerSec 时磁盘耗时优先');
  assert.equal(lookupTurnRate({ uuid: 'only-u1', durationMs: 2000, usage: { output_tokens: 0 } }), null,
    '回合自带 durationMs 但无输出 token 时不拿旧缓存顶替');
  assert.equal(computeTokenRate(300, 2000), 150, 'computeTokenRate 口径不变');
});

// ── B. App.jsx 源码锚:只写本流新 uuid,重接残缺计时不写缓存 ─────────
check('B1 App 流闭包维护 streamOwnUuids,rememberTurnRate 不再展开 roundUuidsRef', () => {
  const app = read('client/src/App.jsx');
  assert.match(app, /const streamOwnUuids = new Set\(\);/, '流闭包内应单独维护 streamOwnUuids');
  assert.match(app, /streamOwnUuids\.clear\(\)/, 'conversation_reset 时清空本流 uuid 集合');
  const ownAdds = (app.match(/streamOwnUuids\.add\(/g) || []).length;
  assert.ok(ownAdds >= 2, `两处 uuid 收集(message_start 与整条 assistant 快照)都应记入 streamOwnUuids(实际 ${ownAdds} 处)`);
  const refAdds = (app.match(/roundUuidsRef\.current\.add\(/g) || []).length;
  assert.ok(refAdds >= 2, 'roundUuidsRef 仍继续收集(历史判定口径不变)');
  assert.ok(!/rememberTurnRate\(\s*\[finalTurnUuid,\s*\.\.\.roundUuidsRef\.current\]/.test(app),
    '不得再把跨重接累积的 roundUuidsRef 整批写进 rateCache(会覆写历史回合)');
  assert.match(
    app,
    /if \(finalTokensPerSec && \(!reattachPid \|\| resultDurationMs\)\) \{\s*\n\s*rememberTurnRate\(\[finalTurnUuid, \.\.\.streamOwnUuids\], finalTokensPerSec\);/,
    'rememberTurnRate 只写 [finalTurnUuid, ...streamOwnUuids];reattach 未拿到真实 resultDurationMs 时不写缓存',
  );
  // R251-2 / R253: 消费 turn_metrics 伴随事件且无 turn_metrics 时优先 duration_ms（与磁盘 turn_duration 同源）
  assert.match(app, /event\.type === 'turn_metrics' && event\.turnMetrics/, '应消费服务端 turn_metrics 伴随事件');
  assert.match(
    app,
    /if \(typeof event\.duration_ms === 'number' && event\.duration_ms > 0\)\s*\{\s*\n\s*resultDurationMs = event\.duration_ms;\s*\n\s*\}\s*else if \(typeof event\.duration_api_ms === 'number' && event\.duration_api_ms > 0\)/,
    'R251-2: 无 turn_metrics 回落耗时须优先 event.duration_ms 再 event.duration_api_ms',
  );
});

// ── C. 真 session-reader(临时 HOME)────────────────────────────────
const home = mkdtempSync(join(tmpdir(), 'cgui-rate-home-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
const HASH = 'rate-project-hash';
mkdirSync(join(home, '.claude', 'projects', HASH), { recursive: true });
const write = (sid, lines) =>
  writeFileSync(join(home, '.claude', 'projects', HASH, `${sid}.jsonl`), lines.map((x) => JSON.stringify(x)).join('\n') + '\n');
const base = (sid) => ({ sessionId: sid, isSidechain: false, userType: 'external', entrypoint: 'cli', cwd: join(home, 'work'), version: '2.1.267', gitBranch: '' });
const user = (sid, uuid, ts, text) => ({ ...base(sid), type: 'user', uuid, timestamp: ts, message: { role: 'user', content: text } });
const assistant = (sid, uuid, ts, text, out, content = null) => ({
  ...base(sid), type: 'assistant', uuid, timestamp: ts,
  message: {
    role: 'assistant', model: 'claude-sonnet-4-6', id: `msg-${uuid}`,
    content: content || [{ type: 'text', text }],
    usage: { input_tokens: 10, output_tokens: out, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  },
});
const sysDur = (sid, ts, ms) => ({ ...base(sid), type: 'system', subtype: 'turn_duration', durationMs: ms, timestamp: ts });

const { getSessionMessages } = await import('../../server/services/session-reader.js');

await checkAsync('C1 同一回合多条 turn_duration 累加,内部标志不外泄', async () => {
  const sid = 'r251-multi-dur';
  write(sid, [
    user(sid, 'u1', '2026-12-20T10:00:00.000Z', '第一问'),
    assistant(sid, 'a1', '2026-12-20T10:00:02.000Z', '答一', 100),
    sysDur(sid, '2026-12-20T10:00:03.000Z', 1200),
    sysDur(sid, '2026-12-20T10:00:04.000Z', 800),
    user(sid, 'u2', '2026-12-20T10:00:10.000Z', '第二问'),
    assistant(sid, 'a2', '2026-12-20T10:00:11.000Z', '答二', 50),
    sysDur(sid, '2026-12-20T10:00:12.000Z', 500),
  ]);
  const { messages } = await getSessionMessages(sid, HASH);
  const turns = messages.filter((m) => m.type === 'turn');
  assert.equal(turns.length, 2, '两轮回合');
  assert.equal(turns[0].durationMs, 2000, '第一回合 1200+800 累加为 2000(不是 800 覆盖)');
  assert.equal(turns[1].durationMs, 500, '第二回合独立 500');
  for (const t of turns) {
    assert.ok(!Object.keys(t).some((k) => k.startsWith('_')), '内部临时字段不得出现在对外回合 JSON:' + Object.keys(t).join(','));
    assert.ok(!('_durFromSystem' in t), '不得暴露 _durFromSystem');
  }
});

await checkAsync('C2 flushTurn 之后紧跟的真实 turn_duration 覆盖推算值,再来一条继续累加', async () => {
  const sid = 'r251-flush-then-dur';
  write(sid, [
    user(sid, 'u1', '2026-12-20T10:00:00.000Z', '第一问'),
    assistant(sid, 'a1', '2026-12-20T10:00:05.000Z', '答一', 100), // 无 turn_duration 时推算 5000
    user(sid, 'u2', '2026-12-20T10:00:20.000Z', '第二问'), // 处理这条时 flushTurn 第一回合 → 先写入推算值 5000
    sysDur(sid, '2026-12-20T10:00:21.000Z', 3200), // 紧跟其后:真实耗时 3200 必须覆盖推算值
    sysDur(sid, '2026-12-20T10:00:22.000Z', 300), // 同回合再来一条:累加
    assistant(sid, 'a2', '2026-12-20T10:00:25.000Z', '答二', 50),
    sysDur(sid, '2026-12-20T10:00:26.000Z', 700),
  ]);
  const { messages } = await getSessionMessages(sid, HASH);
  assert.deepEqual(messages.map((m) => m.type), ['user', 'turn', 'user', 'turn'], '回合顺序不变');
  const turns = messages.filter((m) => m.type === 'turn');
  assert.equal(turns[0].durationMs, 3500, '第一回合真实耗时 3200+300 覆盖推算值 5000');
  assert.equal(turns[1].durationMs, 700, '第二回合 700');
  assert.ok(!Object.keys(turns[0]).some((k) => k.startsWith('_')), 'flush 后也不得残留内部字段');
});

await checkAsync('C3 tool_result 记录不更新 lastPromptTsMs(新回合推算耗时不被工具结果时间污染)', async () => {
  const sid = 'r251-tool-result-ts';
  write(sid, [
    user(sid, 'u1', '2026-12-20T10:00:00.000Z', '第一问'),
    assistant(sid, 'a1', '2026-12-20T10:00:02.000Z', '', 20, [
      { type: 'text', text: '查一下' }, { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: '/x' } },
    ]),
    // 工具结果走 type:'user' 但只有 tool_result 块,不是真实提问
    { ...base(sid), type: 'user', uuid: 'tr1', timestamp: '2026-12-20T10:00:30.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok', is_error: false }] } },
    // goal_status 附件会切分回合(不推用户气泡、不更新 lastPromptTsMs)
    { ...base(sid), type: 'attachment', uuid: 'g1', timestamp: '2026-12-20T10:00:31.000Z', attachment: { type: 'goal_status', met: false, sentinel: false, condition: 'R251 条件', reason: '继续' } },
    // 新回合没有紧跟真实用户提问:起点应仍是 u1(10:00:00),不是工具结果的 10:00:30
    assistant(sid, 'a3', '2026-12-20T10:00:40.000Z', '继续作答', 30),
  ]);
  const { messages } = await getSessionMessages(sid, HASH);
  const turns = messages.filter((m) => m.type === 'turn');
  assert.equal(turns.length, 2, 'goal 附件切开两个回合');
  assert.equal(turns[1].durationMs, 40000, '第二回合起点取最近一次真实提问 10:00:00 → 40000ms(若被 10:00:30 的工具结果污染会是 10000ms)');
  assert.equal(turns[0].durationMs, 2000, '第一回合估算 10:00:00→10:00:02 不受影响');
});

await checkAsync('C4a R251-1: 空助手回合被丢弃后，后续 turn_duration 不得累加到上一有效回合', async () => {
  const sid = 'r251-empty-assistant';
  write(sid, [
    user(sid, 'u1', '2026-12-20T10:00:00.000Z', '第一问'),
    assistant(sid, 'a1', '2026-12-20T10:00:01.000Z', '答一', 100),
    sysDur(sid, '2026-12-20T10:00:02.000Z', 1000),
    user(sid, 'u2', '2026-12-20T10:00:10.000Z', '第二问'),
    assistant(sid, 'a2-empty', '2026-12-20T10:00:11.000Z', '', 0, []), // 无正文、无思考、无工具调用
    user(sid, 'u3', '2026-12-20T10:00:15.000Z', '第三问'),
    sysDur(sid, '2026-12-20T10:00:20.000Z', 4500),
  ]);
  const { messages } = await getSessionMessages(sid, HASH);
  const turns = messages.filter((m) => m.type === 'turn');
  assert.equal(turns.length, 1, '仅有一个有效回合');
  assert.equal(turns[0].durationMs, 1000, '第一回合保持 1000ms，不得被误累加为 5500ms');
});

await checkAsync('C4b R251-1: 连续两次无助手回复的新用户提问后，turn_duration 不得累加到更早回合', async () => {
  const sid = 'r251-double-unanswered';
  write(sid, [
    user(sid, 'u1', '2026-12-20T10:00:00.000Z', '第一问'),
    assistant(sid, 'a1', '2026-12-20T10:00:01.000Z', '答一', 100),
    sysDur(sid, '2026-12-20T10:00:02.000Z', 1000),
    user(sid, 'u2', '2026-12-20T10:00:10.000Z', '第二问（无回复）'),
    user(sid, 'u3', '2026-12-20T10:00:15.000Z', '第三问'),
    sysDur(sid, '2026-12-20T10:00:20.000Z', 4500),
  ]);
  const { messages } = await getSessionMessages(sid, HASH);
  const turns = messages.filter((m) => m.type === 'turn');
  assert.equal(turns.length, 1, '仅有一个有效回合');
  assert.equal(turns[0].durationMs, 1000, '第一回合保持 1000ms，不得被误累加为 5500ms');
});

await checkAsync('C4c R251-1: compact 压缩分隔后的 turn_duration 不得累加到压缩前回合', async () => {
  const sid = 'r251-compact-sep';
  write(sid, [
    user(sid, 'u1', '2026-12-20T10:00:00.000Z', '第一问'),
    assistant(sid, 'a1', '2026-12-20T10:00:01.000Z', '答一', 100),
    sysDur(sid, '2026-12-20T10:00:02.000Z', 1000),
    { ...base(sid), type: 'user', uuid: 'cmp1', isCompactSummary: true, timestamp: '2026-12-20T10:00:05.000Z', message: { role: 'user', content: 'summary' } },
    sysDur(sid, '2026-12-20T10:00:09.000Z', 3000),
  ]);
  const { messages } = await getSessionMessages(sid, HASH);
  const turns = messages.filter((m) => m.type === 'turn');
  assert.equal(turns.length, 1);
  assert.equal(turns[0].durationMs, 1000, '压缩后的耗时不得累加到压缩前回合');
});

try { rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }

console.log(`\ncheck-token-rate-turns: ${pass} passed, ${fails.length} failed`);
process.exit(fails.length ? 1 : 0);
