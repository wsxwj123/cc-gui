#!/usr/bin/env node
// 单测 r216 T1:共用件 server/utils/message-anchor.js 与裁剪(session-history.js 的 OPS.trim + 提交阶段)。
//   纯函数:附带前缀(接口 3.0 的 9 个示例 + 前缀里的标题记录接回)、编号重复 409、「本来就不在」成立 / 四种不成立、
//           isMeta 行与纯 tool_result 行不算提问行、两种新 400、参数键序、fromTimestamp 照旧;消息对象构造与撤回登记。
//   提交阶段(路由挂在 127.0.0.1 的临时端口上,HOME 指到系统临时目录):「本来就不在」时文件哈希不变、不写备份、撤回已登记;
//           落定前文件变了 → 409 SESSION_CHANGED 且不登记;fromTimestamp 与按编号找到的提交照旧写备份。
//   常驻进程在关闭时追加了这条消息:单测里起不了真进程,用纯函数组合(纯追加可吸收 + 按新内容重算改判为截断)加源码顺序守卫锁住。
// 跑法:node tests/unit/check-r216-trim-anchor.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tmpRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'cgui-r216-t1-'));
const home = path.join(tmpRoot, 'home');
const PROJECT = 'r216-t1-proj';
const projDir = path.join(home, '.claude', 'projects', PROJECT);
fs.mkdirSync(projDir, { recursive: true });
fs.mkdirSync(path.join(home, '.claude-gui'), { recursive: true });
process.env.HOME = home;
process.env.USERPROFILE = home;

// stat 钩子:「落定前文件变了」用例在提交阶段第 N 次 stat 会话文件之前追加一行。不设钩子时原样透传。
const realStat = fs.promises.stat;
let statHook = null;
fs.promises.stat = async function hookedStat(p, ...rest) {
  if (statHook) await statHook(String(p));
  return realStat.call(this, p, ...rest);
};
syncBuiltinESMExports();

const anchor = await import('../../server/utils/message-anchor.js');
const hist = await import('../../server/routes/session-history.js');
const express = (await import('express')).default;

const results = [];
async function check(name, fn) {
  try { await fn(); results.push(true); console.log(`  ok  ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n       ') : e}`); }
}

const SID = 'a2160000-0000-4000-8000-0000000000aa';
const rid = () => crypto.randomUUID();
const J = (o) => JSON.stringify(o);
const toRaw = (recs) => `${recs.map((r) => (typeof r === 'string' ? r : J(r))).join('\n')}\n`;
const R = {
  enq: () => ({ type: 'queue-operation', operation: 'enqueue', timestamp: '2026-11-27T10:00:01.000Z', sessionId: SID, content: 'q' }),
  deq: () => ({ type: 'queue-operation', operation: 'dequeue', timestamp: '2026-11-27T10:00:01.000Z', sessionId: SID }),
  noUuid: (type) => ({ type, sessionId: SID }),
  att: (kind) => ({ type: 'attachment', uuid: rid(), attachment: { type: kind }, sessionId: SID }),
  asst: (uuid = rid(), ts = '2026-11-27T10:00:02.000Z') => ({ type: 'assistant', uuid, timestamp: ts, message: { role: 'assistant', content: [{ type: 'text', text: '回复' }] }, sessionId: SID }),
  meta: () => ({ type: 'user', uuid: rid(), isMeta: true, message: { role: 'user', content: '<command-name>/context</command-name>' }, sessionId: SID }),
  boundary: () => ({ type: 'system', subtype: 'compact_boundary', uuid: rid(), sessionId: SID }),
  summary: () => ({ type: 'user', uuid: rid(), isCompactSummary: true, message: { role: 'user', content: '摘要' }, sessionId: SID }),
  user: (uuid = rid(), content = '问题', ts = '2026-11-27T10:00:01.000Z') => ({ type: 'user', uuid, timestamp: ts, message: { role: 'user', content }, sessionId: SID }),
  toolResult: () => ({ type: 'user', uuid: rid(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] }, sessionId: SID }),
  title: (t) => ({ type: 'custom-title', customTitle: t, sessionId: SID }),
};

// r217(PLAN 第 6 节):回退改走命令行原生功能、不再改写会话记录,本文件里测附带前缀截断、按编号截断的新内容与报告、
// 「本来就不在」的文件证明、trim 提交路径(含源码顺序守卫)的用例随被取代的实现一起删除;新做法的断言在
// check-r217-branch(回退计划)、check-r217-handoff(交付账本与撤回)、check-r217-history(预览与提交、源码守卫)与验收 r217-native-rollback。
// 这里保留共用件 message-anchor.js 的用例与 closeWriteAbsorbable 的用例(它仍服务于其他历史操作的提交)。

console.log('共用件 message-anchor.js');

await check('userTurnMessage:不给编号时与改动前逐字相同;合法编号带 uuid;不合法的不带', () => {
  const content = [{ type: 'text', text: '你好' }];
  assert.equal(J(anchor.userTurnMessage('hi')), J({ type: 'user', message: { role: 'user', content: 'hi' } }));
  assert.equal(J(anchor.userTurnMessage(content, undefined)), J({ type: 'user', message: { role: 'user', content } }));
  const u = rid();
  assert.deepEqual(anchor.userTurnMessage('hi', u), { type: 'user', message: { role: 'user', content: 'hi' }, uuid: u });
  assert.ok(!('uuid' in anchor.userTurnMessage('hi', u.toUpperCase())), '大写不带');
  assert.ok(!('uuid' in anchor.userTurnMessage('hi', '')), '空串不带');
});

await check('撤回登记:只收小写第 4 版 UUID、24 小时过期、最多 2000 条(最早的先挤掉)、应答体只有三个字段', () => {
  anchor.__resetMessageWithdrawals();
  const t0 = 1_800_000_000_000;
  const u = rid();
  assert.equal(anchor.isMessageWithdrawn(u, t0), false);
  assert.equal(anchor.markMessageWithdrawn(u, t0), true);
  assert.equal(anchor.isMessageWithdrawn(u, t0 + 24 * 3600_000 - 1), true);
  assert.equal(anchor.isMessageWithdrawn(u, t0 + 24 * 3600_000), false, '满 24 小时过期');
  assert.equal(anchor.markMessageWithdrawn('not-a-uuid', t0), false);
  assert.equal(anchor.markMessageWithdrawn(rid().toUpperCase(), t0), false);
  anchor.__resetMessageWithdrawals();
  const ids = Array.from({ length: 2001 }, rid);
  ids.forEach((id, i) => anchor.markMessageWithdrawn(id, t0 + i));
  assert.equal(anchor.__messageWithdrawalCount(), 2000);
  assert.equal(anchor.isMessageWithdrawn(ids[0], t0 + 3000), false, '最早的被挤掉');
  assert.equal(anchor.isMessageWithdrawn(ids[2000], t0 + 3000), true);
  anchor.markMessageWithdrawn(ids[1], t0 + 5000); // 重复登记挪到最后
  anchor.markMessageWithdrawn(rid(), t0 + 5001);
  assert.equal(anchor.isMessageWithdrawn(ids[1], t0 + 5002), true, '重复登记的没被挤掉');
  assert.equal(anchor.isMessageWithdrawn(ids[2], t0 + 5002), false, '挤掉的是下一条最早的');
  anchor.__resetMessageWithdrawals();
  assert.equal(J(anchor.messageWithdrawnBody()), J({ ok: false, code: 'CHAT_MESSAGE_WITHDRAWN', error: '这条消息已经回退，没有交给命令行' }));
});

console.log('closeWriteAbsorbable(其他历史操作的提交仍在用)');

await check('常驻进程关闭时的追加:纯追加且确实关了本会话的常驻空闲进程才可吸收;改写既有行、没关进程都不吸收', () => {
  const prevRaw = toRaw([R.user(rid(), '前一条'), R.asst()]);
  const appended = prevRaw + toRaw([R.enq(), R.deq(), R.user(rid(), '这条'), R.asst()]);
  assert.equal(hist.closeWriteAbsorbable({ prevRaw, freshRaw: appended, idleSlotsClosed: true }), true);
  assert.equal(hist.closeWriteAbsorbable({ prevRaw, freshRaw: appended, idleSlotsClosed: false }), false, '没关进程');
  assert.equal(hist.closeWriteAbsorbable({ prevRaw, freshRaw: toRaw([R.user(rid(), '改写')]), idleSlotsClosed: true }), false, '改写既有行');
  assert.equal(hist.closeWriteAbsorbable({ prevRaw, freshRaw: null, idleSlotsClosed: true }), false, '读不到');
});

const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
