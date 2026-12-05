// check-r219-chat-slot:发消息一路的会话目录名(server/routes/chat.js;r219 方案第 2 节 chat.js 一条、风险 R3;
// 开发自写单测 ⑤ 的后半「建 slot 时超时 → turn-complete 的 projectHash 为 null、之后重算」与 ⑥ 的发消息一路「win32 与改前逐字相同」)。
// node tests/unit/check-r219-chat-slot.mjs
// 家目录、projects 目录都在系统临时目录物理路径下的 mkdtemp 目录里,不读写真实 ~/.claude、~/.claude-gui。
// 「取真实路径一直不返回」用注入的、永不返回的 realpath 造(slotProjectDirName 把 realpathOf / timeoutMs 透传给 resolveProjectDirName)。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r219-chat-slot-')));
const HOME = path.join(TMP, 'home');
const PROJECTS = path.join(HOME, '.claude', 'projects');
for (const d of [PROJECTS, path.join(HOME, '.claude-gui')]) fs.mkdirSync(d, { recursive: true });
process.env.HOME = HOME; process.env.USERPROFILE = HOME; process.env.CGUI_DISABLE_FILE_WATCHER = '1';
for (const k of Object.keys(process.env)) if (/^ANTHROPIC_/.test(k) || /^(https?|all)_proxy$/i.test(k) || k === 'CLAUDE_CONFIG_DIR') delete process.env[k];

const chat = await import('../../server/routes/chat.js');
const { clients } = await import('../../server/broadcast.js');
const { canonicalCwd, projectDirNameOf } = await import('../../server/utils/safe-path.js');

const results = [];
async function check(name, fn) {
  try { await fn(); results.push(true); console.log(`  ok   ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 4).join('\n       ')}`); }
}

const legacy = (s) => s.replace(/[^A-Za-z0-9]/g, '-');
const hang = () => new Promise(() => {}); // 一直不返回的 realpath
const mustNotResolve = async () => { throw new Error('不该取真实路径'); };
const sent = [];
const fakeClient = { readyState: 1, send: (m) => sent.push(JSON.parse(m)) };
clients.add(fakeClient);
const resultLine = (sid) => JSON.stringify({ type: 'result', session_id: sid, result: 'done', is_error: false });
const lastTurnComplete = (sid) => sent.filter((m) => m && m.type === 'turn-complete' && m.sessionId === sid).at(-1);
const newSlot = (cwd, sessionId) => ({ cwd, sessionId, projectDirName: null, projectDirNameFor: null, completeNotified: false });
const darwin = (extra = {}) => ({ platform: 'darwin', projectsDir: PROJECTS, ...extra });

// 夹具:真实目录 R 与指向它的符号链接 L(都是普通 ASCII 短路径,N(R) = 旧(R),与 旧(L) 不同)。
const R = path.join(TMP, 'ws', 'real-dir');
fs.mkdirSync(R, { recursive: true });
const L = path.join(TMP, 'ws', 'link-dir');
fs.symlinkSync(R, L);
const NR = projectDirNameOf(fs.realpathSync(R), 'darwin');

console.log('[⑤ 建 slot 时取真实路径超时]');
await check('超时:slotProjectDirName 返回 null、slot 上不缓存;turn-complete 的 projectHash 为 null(不退回只做替换)', async () => {
  const slot = newSlot(L, 'sid-timeout');
  const t0 = Date.now();
  assert.equal(await chat.slotProjectDirName(slot, darwin({ realpathOf: hang, timeoutMs: 40 })), null);
  assert.ok(Date.now() - t0 < 2000, '到点按超时返回');
  assert.equal(slot.projectDirName, null, '超时结果不缓存');
  chat.maybeBroadcastTurnComplete(slot, resultLine('sid-timeout'));
  const ev = lastTurnComplete('sid-timeout');
  assert.ok(ev, '发了 turn-complete');
  assert.equal(ev.projectHash, null);
});
await check('之后同一 slot 再取会重算:取到 N(真实路径) 并存下,下一回合的 turn-complete 带它;存下后不再取真实路径', async () => {
  const slot = newSlot(L, 'sid-retry');
  assert.equal(await chat.slotProjectDirName(slot, darwin({ realpathOf: hang, timeoutMs: 40 })), null);
  chat.maybeBroadcastTurnComplete(slot, resultLine('sid-retry'));
  assert.equal(lastTurnComplete('sid-retry').projectHash, null);
  assert.equal(await chat.slotProjectDirName(slot, darwin()), NR, '重算用真实的 realpath');
  assert.equal(slot.projectDirName, NR);
  assert.equal(slot.projectDirNameFor, L);
  assert.equal(await chat.slotProjectDirName(slot, darwin({ realpathOf: mustNotResolve })), NR, '存下之后直接用');
  slot.completeNotified = false; // 复用常驻进程开新回合时清零(同生产)
  chat.maybeBroadcastTurnComplete(slot, resultLine('sid-retry'));
  assert.equal(lastTurnComplete('sid-retry').projectHash, NR);
});

console.log('[建 slot 时取到目录名]');
await check('符号链接:slot 上存 N(R),turn-complete 带它,不是按符号链接路径只做替换', async () => {
  const slot = newSlot(L, 'sid-link');
  assert.equal(chat.turnCompleteProjectHash(slot, 'darwin'), null, '取到之前没有值 → null');
  assert.equal(await chat.slotProjectDirName(slot, darwin()), NR);
  assert.notEqual(NR, legacy(L));
  assert.equal(chat.turnCompleteProjectHash(slot, 'darwin'), NR);
  chat.maybeBroadcastTurnComplete(slot, resultLine('sid-link'));
  assert.equal(lastTurnComplete('sid-link').projectHash, NR);
});
await check('slot 上的值对应的 cwd 不是当前 cwd 时不用它:广播发 null,异步取值重算', async () => {
  const slot = { ...newSlot(R, 'sid-stale'), projectDirName: 'stale-name', projectDirNameFor: '/somewhere/else' };
  assert.equal(chat.turnCompleteProjectHash(slot, 'darwin'), null);
  assert.equal(await chat.slotProjectDirName(slot, darwin()), NR);
  assert.equal(chat.turnCompleteProjectHash(slot, 'darwin'), NR);
});
await check('cwd 为空:广播 null(同改前);异步取值按旧规则得空串', async () => {
  const slot = newSlot('', 'sid-empty');
  assert.equal(await chat.slotProjectDirName(slot, darwin({ realpathOf: mustNotResolve })), '');
  assert.equal(chat.turnCompleteProjectHash(slot, 'darwin'), null);
  assert.equal(chat.turnCompleteProjectHash({ cwd: undefined }, 'darwin'), null);
});

console.log('[⑥ win32:发消息一路与改前逐字相同]');
await check('广播按原 cwd 只做替换;子代理用量、/context 归属按 canonicalCwd 只做替换;不截断、不取真实路径、不读写 slot 上的值', async () => {
  const winCwd = 'C:\\Users\\Admin\\Desktop\\MyProj';
  const slot = { cwd: winCwd, projectDirName: 'bogus', projectDirNameFor: winCwd };
  assert.equal(chat.turnCompleteProjectHash(slot, 'win32'), 'C--Users-Admin-Desktop-MyProj');
  assert.equal(await chat.slotProjectDirName(slot, { platform: 'win32', realpathOf: mustNotResolve }), 'c--users-admin-desktop-myproj');
  assert.equal(await chat.slotProjectDirName(slot, { platform: 'win32' }), canonicalCwd(winCwd, 'win32').replace(/[^A-Za-z0-9]/g, '-'));
  assert.equal(slot.projectDirName, 'bogus', 'win32 不写 slot 上的值');
  const longWin = 'D:\\' + 'abcdefghij\\'.repeat(25) + 'Tail';
  assert.ok(legacy(longWin).length > 200);
  assert.equal(chat.turnCompleteProjectHash({ cwd: longWin }, 'win32'), legacy(longWin), '广播不截断');
  assert.equal(await chat.slotProjectDirName({ cwd: longWin }, { platform: 'win32' }), legacy(canonicalCwd(longWin, 'win32')), '不截断');
  assert.equal(chat.turnCompleteProjectHash({ cwd: '' }, 'win32'), null);
  assert.equal(await chat.slotProjectDirName({ cwd: '' }, { platform: 'win32' }), '');
});

console.log('[R3 源码守卫]');
await check('建 slot 只有一处;最后一次查现成 slot 到登记之间没有 await;取目录名的 await 在登记与首条推入之后、启动命令行之前,且是这段里唯一的 await', () => {
  const src = fs.readFileSync(new URL('../../server/routes/chat.js', import.meta.url), 'utf8');
  const code = (s) => s.replace(/\/\/.*$/gm, '');
  assert.equal((src.match(/activeProcesses\.set\(/g) || []).length, 1, '只有一处登记 slot');
  const iGate = src.indexOf('const keeper = sessionId ? findUsableSessionSlot(sessionId) : null;');
  const iSet = src.indexOf('activeProcesses.set(procId, slot);');
  const iPush = src.indexOf('input.push(userTurnMessage(turnContent, messageUuid));', iSet);
  const iAwait = src.indexOf('await slotProjectDirName(slot);', iSet);
  // r225 第 21 条:启动命令行收进 startQuery()(定义里没有 await,在下面「只有一个 await」的范围内一并核),锚点跟着改。
  const iQuery = src.indexOf('q = startQuery();', iSet);
  assert.ok(iGate > 0 && iGate < iSet && iSet < iPush && iPush < iAwait && iAwait < iQuery, JSON.stringify({ iGate, iSet, iPush, iAwait, iQuery }));
  assert.equal(code(src.slice(iGate, iSet)).indexOf('await'), -1, '查现成 slot 到登记之间不能有 await');
  assert.equal(code(src.slice(iSet, iQuery)).split('await').length - 1, 1, '登记到启动命令行之间只有取目录名这一个 await');
});

clients.delete(fakeClient);
fs.rmSync(TMP, { recursive: true, force: true });
const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
