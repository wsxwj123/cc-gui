// check-r223-user-waiting:POST /api/chat 因「排队回合在跑 / 有无终态 later 编号」回 409 queued-turn-running 时,用户请求同
// 409 CHAT_SESSION_BUSY 一样给该会话记「用户在等」(r223 小修;接口 3.7)。跨会话自动回合(内部回合)被拒不记。
// node tests/unit/check-r223-user-waiting.mjs
// 用 r151b 的 SDK 桩驱动真实 chatRoute 与消息泵;不起命令行、不连网;HOME 指向 realpath(tmpdir) 下自建的临时目录,结束时只删它。
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { registerR151bSdkStub } from './helpers/r151b-sdk-stub.mjs';
import { pretrustInProcess } from './helpers/pretrust.mjs';

const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'r223-user-waiting-')));
const HOME = join(TMP, 'home'); const BIN = join(TMP, 'bin'); const WORK = join(TMP, 'work');
for (const d of [join(HOME, '.claude', 'sessions'), join(HOME, '.claude-gui'), BIN, WORK]) mkdirSync(d, { recursive: true });
process.env.HOME = HOME; process.env.USERPROFILE = HOME; process.env.CGUI_DISABLE_FILE_WATCHER = '1';
for (const k of Object.keys(process.env)) if (/^ANTHROPIC_/.test(k)) delete process.env[k];
writeFileSync(join(BIN, 'claude'), '#!/bin/sh\ncase "$1" in\n  --version) echo "2.1.334 (Claude Code)";;\n  --help) echo "Usage: claude [options]";;\nesac\nexit 0\n');
chmodSync(join(BIN, 'claude'), 0o755);
process.env.PATH = `${BIN}:/usr/bin:/bin`;

registerR151bSdkStub();
const ctl = (globalThis.__r151bSdkControl = {});
// 第二批第 17 条:只有能力表含 msg_lifecycle_v1 的命令行才接受排队交付;本文件的桩模拟会发生命周期事件的命令行。
ctl.initCapabilities = ['msg_lifecycle_v1'];
const { default: express } = await import('express');
const chat = await import('../../server/routes/chat.js');
await pretrustInProcess([WORK]); // r249a:夹具工作区预先信任(起命令行要求工作区已信任)
const { getActiveChatProcesses, closeAllPersistentProcesses, startInternalTurn, userWaitingOnSession } = chat;

const results = [];
async function check(name, fn) {
  try { await fn(); results.push(true); console.log(`  ok  ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 5).join('\n       ')}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, what, ms = 8000) {
  for (const t = Date.now(); Date.now() - t < ms;) { const v = pred(); if (v) return v; await sleep(10); }
  throw new Error(`等不到:${what}`);
}
let open = null;
const hold = new Promise((r) => { open = r; });
ctl.reply = (input) => (JSON.stringify(input?.message?.content ?? '').includes('[HOLD]') ? hold.then(() => 'ok') : 'ok');
const app = express(); app.use(express.json()); app.use('/api', chat.default);
const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
const api = async (path, body) => {
  const r = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const BODY = (extra) => ({ prompt: 'x', cwd: WORK, model: 'r223-model', permissionMode: 'default', keepAlive: true, promptSuggestions: false, ...extra });

await check('有无终态 later 编号:跨会话自动回合被拒(CHAT_SESSION_BUSY)不记「用户在等」;用户消息被拒(queued-turn-running)记上', async () => {
  const first = await api('/chat', BODY({ prompt: '首条 [HOLD]' }));
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const sid = await waitFor(() => getActiveChatProcesses().find((p) => p.pid === first.body.pid)?.sessionId, '拿到会话编号');
  const q = await api('/chat/queue', { sessionId: sid, uuid: randomUUID(), content: '排队的一条' });
  assert.equal(q.status, 200, JSON.stringify(q.body));
  assert.equal(userWaitingOnSession(sid), false);
  const internal = await startInternalTurn(BODY({ sessionId: sid, prompt: '跨会话' }), { source: 'r223-unit' });
  assert.equal(internal.body.code, 'CHAT_SESSION_BUSY');
  assert.equal(userWaitingOnSession(sid), false, '内部回合被拒不记');
  const r = await api('/chat', BODY({ sessionId: sid, prompt: '又发一条' }));
  assert.deepEqual([r.status, r.body.code], [409, 'queued-turn-running']);
  assert.equal(userWaitingOnSession(sid), true, '用户消息被拒:记「用户在等」');
  const after = await startInternalTurn(BODY({ sessionId: sid, prompt: '跨会话' }), { source: 'r223-unit' });
  assert.equal(after.body.code, 'CHAT_SESSION_BUSY', '用户在等期间跨会话自动回合照旧退回排队');
});

open();
closeAllPersistentProcesses();
await new Promise((resolve) => server.close(resolve));
rmSync(TMP, { recursive: true, force: true }); // 只删本次 mkdtemp 建的临时目录
const failed = results.filter((ok) => !ok).length;
console.log(`\ncheck-r223-user-waiting: ${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
