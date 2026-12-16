#!/usr/bin/env node
// 单测 r216 T3:发送接口的消息编号(server/routes/chat.js)。
//   validateChatTurnInput:messageUuid 给了就必须是小写第 4 版 UUID(400 CHAT_INVALID_INPUT),且先于服务实例标识的检查。
//   撤回登记命中:入口处(判断会话是否正忙、入口钩子之前)与冷启动起进程之前各拦一次 → 409 CHAT_MESSAGE_WITHDRAWN,
//     不起进程、不推入、回合记录已撤掉(同一 clientTurnId 再发仍是 409,不是回放已有回合)。冷启动那一处用入口钩子在等待期间
//     登记撤回来走到。复用路径要一个真的常驻进程,这里用源码守卫锁住位置(重置回合状态之前、到推入之间没有 await)。
//   两处推入都经 userTurnMessage(turnContent, messageUuid)。
// 路由挂在 127.0.0.1 的临时端口上;HOME 指到系统临时目录;PATH 最前面放一个立即退出的假 claude,万一回归走到起进程也不会起真命令行。
// 跑法:node tests/unit/check-r216-chat-anchor.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tmpRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'cgui-r216-t3-'));
const home = path.join(tmpRoot, 'home');
const work = path.join(home, 'work');
const fakebin = path.join(tmpRoot, 'fakebin');
fs.mkdirSync(work, { recursive: true });
fs.mkdirSync(path.join(home, '.claude-gui'), { recursive: true });
fs.mkdirSync(fakebin, { recursive: true });
fs.writeFileSync(path.join(fakebin, 'claude'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.PATH = `${fakebin}${path.delimiter}${process.env.PATH || ''}`;
process.env.CGUI_DISABLE_FILE_WATCHER = '1';

const express = (await import('express')).default;
const chat = await import('../../server/routes/chat.js');
// r249a:后端首次判定信任之后才用到的夹具工作区算未信任(发送回 403);先记成已信任(只写 CC-GUI 自己的记录)
await (await import('./helpers/pretrust.mjs')).pretrustInProcess(work);
const anchor = await import('../../server/utils/message-anchor.js');

const results = [];
async function check(name, fn) {
  try { await fn(); results.push(true); console.log(`  ok  ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n       ') : e}`); }
}
const J = (o) => JSON.stringify(o);
const FMT = 'messageUuid 必须是小写的第 4 版标准 UUID';
const WITHDRAWN = J({ ok: false, code: 'CHAT_MESSAGE_WITHDRAWN', error: '这条消息已经回退，没有交给命令行' });

await check('validateChatTurnInput:messageUuid 格式错 → 400 CHAT_INVALID_INPUT;合法或不给不拦;格式检查先于服务实例标识', () => {
  const base = { prompt: '你好', cwd: work, clientTurnId: 'ct-r216' };
  // 版本位固定是下标 14 的那个字符,直接改它。按「第一个以 4 开头的分段」替换的写法,
  // 第二段恰好以 4 开头时(约 1/16)会改错位置,造出来的仍是合法的第 4 版编号。
  const v4 = crypto.randomUUID();
  const v1 = `${v4.slice(0, 14)}1${v4.slice(15)}`;
  for (const bad of [crypto.randomUUID().toUpperCase(), v1, '', 123, {}, 'abc']) {
    assert.deepEqual(chat.validateChatTurnInput({ ...base, messageUuid: bad }), { ok: false, status: 400, code: 'CHAT_INVALID_INPUT', error: FMT }, J(bad));
  }
  for (const okVal of [crypto.randomUUID(), null, undefined]) {
    assert.deepEqual(chat.validateChatTurnInput({ ...base, messageUuid: okVal }), { ok: true }, J(okVal));
  }
  const foreignEpoch = chat.validateChatTurnInput({ ...base, serverEpoch: 'another-instance', messageUuid: 'bad' });
  assert.equal(foreignEpoch.code, 'CHAT_INVALID_INPUT');
  assert.equal(chat.validateChatTurnInput({ ...base, serverEpoch: 'another-instance', messageUuid: crypto.randomUUID() }).code, 'TURN_SERVER_CHANGED');
});

const app = express();
app.use(express.json());
app.use('/api', chat.default);
const server = await new Promise((resolve, reject) => {
  const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  srv.once('error', reject);
});
const base = `http://127.0.0.1:${server.address().port}`;
async function postChat(body) {
  const res = await fetch(`${base}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: J(body) });
  return { status: res.status, text: await res.text() };
}
const chatBody = (sid, messageUuid, clientTurnId = `ct${crypto.randomBytes(5).toString('hex')}`) => ({
  prompt: 'r216 被撤回的消息', sessionId: sid, cwd: work, clientTurnId, model: 'claude-sonnet-4-6', permissionMode: 'default', keepAlive: true, messageUuid,
});
const slotsOf = (sid) => chat.getActiveChatProcesses().filter((p) => p.sessionId === sid);
let hookCalls = 0;
let onHook = null;
const unregister = chat.registerSessionRuntimeHooks({ chatEntry: async () => { hookCalls += 1; if (onHook) onHook(); return null; } });

try {
  await check('发送 messageUuid 格式错 → 400,应答只有 ok/code/error', async () => {
    const r = await postChat(chatBody(crypto.randomUUID(), 'NOT-A-UUID'));
    assert.equal(r.status, 400);
    assert.equal(r.text, J({ ok: false, code: 'CHAT_INVALID_INPUT', error: FMT }));
  });

  await check('入口处:已撤回的编号 → 409 CHAT_MESSAGE_WITHDRAWN(应答只有三个字段),入口钩子没被调用,没有起进程', async () => {
    anchor.__resetMessageWithdrawals();
    const sid = crypto.randomUUID();
    const msg = crypto.randomUUID();
    anchor.markMessageWithdrawn(msg);
    const calls = hookCalls;
    const r = await postChat(chatBody(sid, msg));
    assert.equal(r.status, 409, r.text);
    assert.equal(r.text, WITHDRAWN);
    assert.equal(hookCalls, calls, '入口钩子在撤回检查之后');
    assert.deepEqual(slotsOf(sid), []);
  });

  await check('冷启动起进程之前:等待期间才登记的撤回 → 409,不起进程;同一 clientTurnId 再发仍 409(回合记录已撤掉)', async () => {
    anchor.__resetMessageWithdrawals();
    const sid = crypto.randomUUID();
    const msg = crypto.randomUUID();
    const turnId = `ct${crypto.randomBytes(5).toString('hex')}`;
    onHook = () => anchor.markMessageWithdrawn(msg); // 入口钩子的等待期间登记 = 回退判定落在入口检查之后
    const calls = hookCalls;
    let r;
    try { r = await postChat(chatBody(sid, msg, turnId)); } finally { onHook = null; }
    assert.equal(hookCalls, calls + 1, '这一次走过了入口检查与入口钩子');
    assert.equal(r.status, 409, r.text);
    assert.equal(r.text, WITHDRAWN);
    assert.deepEqual(slotsOf(sid), [], '没有起进程');
    const again = await postChat(chatBody(sid, msg, turnId));
    assert.equal(again.status, 409, again.text);
    assert.equal(again.text, WITHDRAWN, '没留回合记录:不是回放');
    assert.deepEqual(slotsOf(sid), []);
  });
} finally {
  unregister();
  await new Promise((resolveClose) => server.close(resolveClose));
}

await check('源码守卫:编号取法、入口检查在第一道忙碌判断与入口钩子之前、忙碌出口优先回撤回、两处推入前的检查与推入同步', () => {
  const src = fs.readFileSync(path.join(HERE, '..', '..', 'server', 'routes', 'chat.js'), 'utf8');
  const code = (s) => s.replace(/\/\/.*$/gm, ''); // 去掉行注释再找 await(注释里会写「await 之前」之类)
  const post = src.slice(src.indexOf('async function handleChatPost('));
  const CHECK = 'if (messageUuid && isMessageWithdrawn(messageUuid))';
  const iTake = post.indexOf('const messageUuid = isMessageUuid(req.body.messageUuid) ? req.body.messageUuid : null;');
  const iBusyFn = post.indexOf('const rejectSessionBusy = (turnRunning = null) => {');
  const iBusyEnd = post.indexOf("return 'handled';", iBusyFn);
  const iEarly = post.indexOf(`${CHECK} return rejectWithdrawn();`, iBusyEnd);
  const iFirstBusy = post.indexOf('if (sessionId && sessionSlotReserved(sessionId)) {');
  const iHook = post.indexOf('await runChatEntryHook(');
  assert.ok(iTake > 0 && iBusyFn > iTake, '编号在进入任何判断之前取出');
  assert.ok(iEarly > iBusyFn && iEarly < iFirstBusy && iFirstBusy < iHook, `入口检查位置 ${[iBusyFn, iEarly, iFirstBusy, iHook]}`);
  assert.ok(code(post.slice(iEarly, iFirstBusy)).indexOf('await') === -1, '入口检查到第一道忙碌判断之间没有 await');
  const busyHead = post.slice(iBusyFn, iBusyFn + 400);
  assert.ok(code(busyHead).includes(`${CHECK} return rejectWithdrawn();`) && busyHead.indexOf(CHECK) < busyHead.indexOf('releaseInternalColdStart(req);'), '忙碌出口先查撤回');

  const iReuseRecheck = post.indexOf('const reuseRecheck = runEntryRecheck(entry);');
  const iReuseCheck = post.indexOf(CHECK, iReuseRecheck);
  const iIdleFalse = post.indexOf('s.idle = false;', iReuseRecheck);
  const iReusePush = post.indexOf('s.input.push(userTurnMessage(turnContent, messageUuid));');
  assert.ok(iReuseRecheck > 0 && iReuseCheck > iReuseRecheck && iIdleFalse > iReuseCheck && iReusePush > iIdleFalse, `复用检查位置 ${[iReuseRecheck, iReuseCheck, iIdleFalse, iReusePush]}`);
  assert.ok(post.slice(iReuseCheck, iIdleFalse).includes('return rejectWithdrawn();'));
  assert.equal(code(post.slice(iReuseCheck, iReusePush)).indexOf('await'), -1, '复用检查到推入之间没有 await');

  const iRecheckOut = post.indexOf('const recheckOut = runEntryRecheck(entry);');
  const iColdCheck = post.indexOf(`${CHECK} return rejectWithdrawn();`, iRecheckOut);
  const iColdBusy = post.indexOf('if (sessionId && (sessionSlotReserved(sessionId)', iRecheckOut);
  const iKeeper = post.indexOf('const keeper = sessionId ? findUsableSessionSlot(sessionId) : null;', iRecheckOut);
  const iSlotSet = post.indexOf('activeProcesses.set(procId, slot);', iRecheckOut);
  const iColdPush = post.indexOf('  input.push(userTurnMessage(turnContent, messageUuid));', iRecheckOut);
  assert.ok(iColdCheck > iRecheckOut && iColdCheck < iColdBusy && iColdBusy < iKeeper && iKeeper < iSlotSet && iSlotSet < iColdPush, `冷启检查位置 ${[iRecheckOut, iColdCheck, iColdBusy, iKeeper, iSlotSet, iColdPush]}`);
  assert.equal(code(post.slice(iColdCheck, iColdPush)).indexOf('await'), -1, '冷启检查到推入之间没有 await');

  assert.equal((src.match(/\.push\(userTurnMessage\(turnContent, messageUuid\)\);/g) || []).length, 2, '两处推入都经构造函数');
  assert.equal((src.match(/\.push\(\{ type: 'user', message: \{ role: 'user', content: turnContent \} \}\)/g) || []).length, 0, '没有残留的旧推入写法');
  assert.equal(J(anchor.userTurnMessage('x', null)), J({ type: 'user', message: { role: 'user', content: 'x' } }), '不给编号时推入对象与改动前逐字相同');
});

fs.rmSync(tmpRoot, { recursive: true, force: true }); // 只删本次 mkdtemp 建的临时目录
const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
