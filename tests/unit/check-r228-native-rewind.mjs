// check-r228-native-rewind:文件还原的两种执行者(r228 方案 1.1、1.2;接口 3.2.1)。
// node tests/unit/check-r228-native-rewind.mjs
// ① server/services/native-file-rewind.js 的续接进程:经真实开发包 query() 起本文件写出的假命令行(说 stream-json 的 initialize 与
//    rewind_files 控制请求;按环境变量 R228_MODE 正常、没有备份、报错、挂住、挂住真还原、收到还原就退出、启动即崩、不肯退出),
//    断言续接进程的选项(resume、开启快照、不加载设置、不起 MCP、不推消息)、同一进程先预演再真还原、限时先终止再返回、名额上限 2。
// ② chat.js 的 rewindFilesOnLiveSlot(假进程表与假 query 对象,不起进程)与源码守卫(options 字面量里的开关)。
// 不起真实命令行、不连网;HOME 指向 mkdtemp 临时目录。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..', '..');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r228-rewind-')));
process.env.HOME = tmp; process.env.USERPROFILE = tmp; process.env.CGUI_DISABLE_FILE_WATCHER = '1';
for (const k of Object.keys(process.env)) if (k.startsWith('ANTHROPIC_')) delete process.env[k];
const nfr = await import('../../server/services/native-file-rewind.js');
const { withSessionOp, setSessionOpChecks } = await import('../../server/services/session-op-lock.js');

const FAKE = path.join(tmp, 'fake-claude.mjs');
const LOG = path.join(tmp, 'fake.jsonl');
const WS = path.join(tmp, 'ws');
fs.mkdirSync(WS, { recursive: true });
// r249a:起命令行前要求工作目录已信任;夹具目录是这里新建的,先记成已信任(只写 CC-GUI 自己的记录,不调真实命令行)
await (await import('./helpers/pretrust.mjs')).pretrustInProcess(WS);
fs.writeFileSync(FAKE, `import fs from 'node:fs';
import readline from 'node:readline';
const mode = process.env.R228_MODE || 'ok';
const log = (o) => fs.appendFileSync(${JSON.stringify(LOG)}, JSON.stringify({ pid: process.pid, ...o }) + '\\n');
log({ kind: 'launch', argv: process.argv.slice(2), cwd: process.cwd(), ckpt: process.env.CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING ?? null,
  quiet: ['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'DISABLE_TELEMETRY', 'DISABLE_ERROR_REPORTING', 'DISABLE_AUTOUPDATER'].map((k) => process.env[k] ?? null),
  hostVar: process.env.CLAUDE_CODE_R228_HOST_MARK ?? null });
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
if (mode === 'crash') {
  process.stderr.write('boom\\n', () => process.exit(3));
} else {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    let msg; try { msg = JSON.parse(line); } catch { return; }
    const req = msg.request || {};
    log({ kind: 'stdin', type: msg.type, subtype: req.subtype ?? null, uuid: req.user_message_id ?? null, dryRun: req.dry_run ?? null });
    if (msg.type !== 'control_request' || mode === 'hang') return;
    const ok = (response) => out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response } });
    const fail = (error) => out({ type: 'control_response', response: { subtype: 'error', request_id: msg.request_id, error } });
    if (req.subtype === 'initialize') return ok({ commands: [] });
    if (req.subtype !== 'rewind_files') return fail('unsupported');
    if (mode === 'hang-real' && req.dry_run !== true) return;
    if (mode === 'exit-on-rewind') process.exit(5);
    if (mode === 'missing') return req.dry_run ? ok({ canRewind: false, error: 'No file checkpoint found for this message.' }) : fail('No file checkpoint found for this message.');
    if (mode === 'disabled') return ok({ canRewind: false, error: 'File rewinding is not enabled.' });
    if (mode === 'error') return fail('Disk exploded at /secret/path');
    if (req.dry_run) return ok({ canRewind: true, filesChanged: ['/w/a.txt', 7, '/w/b.txt'], insertions: 2, deletions: 1 });
    return ok({ canRewind: true, skippedLinks: 1 });
  });
  rl.on('close', () => { log({ kind: 'stdin-closed' }); if (mode === 'stuck-exit') { setInterval(() => {}, 1000); return; } process.exit(0); });
}
`);

const results = [];
async function check(name, fn) {
  try { await fn(); results.push(true); console.log(`  ok  ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 4).join('\n       ')}`); }
}
const rid = () => crypto.randomUUID();
const envFor = (mode) => ({ PATH: process.env.PATH, HOME: tmp, R228_MODE: mode });
const events = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const launches = () => events().filter((e) => e.kind === 'launch');
const eventsOf = (pid) => events().filter((e) => e.pid === pid);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function goneSoon(pid) { for (let i = 0; i < 40 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50)); return !alive(pid); }
const argHas = (argv, flag, value) => argv.includes(`${flag}=${value}`) || argv.some((a, i) => a === flag && argv[i + 1] === value);
const side = (over, work) => nfr.withSideRewind({ sessionId: rid(), cwd: WS, claudePath: FAKE, env: envFor('ok'), ...over }, work);
const lastPid = () => launches().at(-1)?.pid;

await check('续接进程·选项:resume 本会话、开启快照、不加载设置、不起 MCP、不带回退参数、工作目录照传、四个静默变量;一条消息都不推;同一进程先预演再真还原;拿到结果后结束输入、进程退出、名额还回', async () => {
  const sid = rid(); const u = rid();
  const out = await side({ sessionId: sid }, async (rewind) => ({ pre: await rewind(u, { dryRun: true }), real: await rewind(u, { dryRun: false }) }));
  assert.deepEqual(out.pre, { ok: true, result: { canRewind: true, filesChanged: ['/w/a.txt', '/w/b.txt'], insertions: 2, deletions: 1, skippedLinks: 0 } });
  assert.deepEqual(out.real, { ok: true, result: { canRewind: true, filesChanged: [], insertions: 0, deletions: 0, skippedLinks: 1 } });
  const l = launches().at(-1);
  assert.equal(launches().length, 1, '只起一个进程');
  assert.ok(argHas(l.argv, '--resume', sid), l.argv.join(' '));
  assert.ok(l.argv.includes('--strict-mcp-config') && argHas(l.argv, '--setting-sources', ''), l.argv.join(' '));
  assert.ok(!l.argv.some((a) => /^--(resume-session-at|resume-drops-turn|mcp-config|fork-session)/.test(a)), l.argv.join(' '));
  assert.equal(l.ckpt, 'true', '开发包据 enableFileCheckpointing 设环境变量');
  assert.deepEqual(l.quiet, ['1', '1', '1', '1']);
  assert.equal(l.cwd, WS);
  const ev = eventsOf(l.pid);
  assert.deepEqual(ev.filter((e) => e.subtype === 'rewind_files').map((e) => [e.uuid, e.dryRun]), [[u, true], [u, false]]);
  assert.equal(ev.filter((e) => e.kind === 'stdin' && e.type === 'user').length, 0, '不推任何用户消息');
  assert.ok(ev.some((e) => e.kind === 'stdin-closed'), '结束输入');
  assert.equal(alive(l.pid), false, '返回时进程已退出');
  assert.equal(nfr.sideRewindRunningCount(), 0);
});

await check('续接进程·不给 env 时用 cleanChildEnv():宿主会话的 CLAUDE_CODE_* 不漏进去;给了 env 时调用方的对象不被改', async () => {
  process.env.CLAUDE_CODE_R228_HOST_MARK = 'host'; process.env.R228_MODE = 'ok';
  try { assert.equal((await side({ env: null }, (rewind) => rewind(rid(), { dryRun: true }))).ok, true); }
  finally { delete process.env.CLAUDE_CODE_R228_HOST_MARK; delete process.env.R228_MODE; }
  assert.equal(launches().at(-1).hostVar, null);
  const env = envFor('ok'); const before = JSON.stringify(env);
  await side({ env }, (rewind) => rewind(rid(), { dryRun: true }));
  assert.equal(JSON.stringify(env), before);
});

await check('续接进程·没有备份:两种原文都归 canRewind:false(预演的返回与真还原抛出的异常同形);其余报错 → cli-error,真还原 partial:true、预演 false,原文只在 detail', async () => {
  const u = rid();
  const miss = await side({ env: envFor('missing') }, async (rewind) => [await rewind(u, { dryRun: true }), await rewind(u, { dryRun: false })]);
  for (const r of miss) assert.deepEqual(r, { ok: true, result: { canRewind: false, error: 'No file checkpoint found for this message.', filesChanged: [], insertions: 0, deletions: 0, skippedLinks: 0 } });
  const dis = await side({ env: envFor('disabled') }, (rewind) => rewind(u, { dryRun: true }));
  assert.equal(dis.result.canRewind, false); assert.equal(dis.result.error, 'File rewinding is not enabled.');
  assert.ok(nfr.isCheckpointMissingText('File rewinding is not enabled.') && !nfr.isCheckpointMissingText('Disk exploded'));
  const err = await side({ env: envFor('error') }, async (rewind) => [await rewind(u, { dryRun: true }), await rewind(u, { dryRun: false })]);
  assert.equal(err[0].ok, false); assert.equal(err[0].kind, 'failed'); assert.equal(err[0].reason, 'cli-error'); assert.equal(err[0].partial, false);
  assert.equal(err[1].reason, 'cli-error'); assert.equal(err[1].partial, true);
  assert.equal(err[1].error, '命令行报错'); assert.match(err[1].detail, /Disk exploded/);
});

await check('超时先终止再放锁:预演挂住 → 到点(800ms)中止进程并等它退出,rewind 才返回 timeout;返回时进程已不在;排在后面的会话操作开始时进程早已退出', async () => {
  setSessionOpChecks({ isRunning: () => false, registration: async () => 'none' });
  const sid = rid();
  const file = path.join(tmp, 'projects', '-ws', `${sid}.jsonl`);
  let pidAtFail = null; let aliveAtFail = null; let nextSawAlive = null;
  const t0 = Date.now();
  const first = withSessionOp(file, 'rewind-preview', () => side({ sessionId: sid, env: envFor('hang'), timeoutMs: 800 }, async (rewind) => {
    const r = await rewind(rid(), { dryRun: true });
    pidAtFail = lastPid(); aliveAtFail = alive(pidAtFail);
    return r;
  }));
  const second = withSessionOp(file, 'rewind-files', async () => { nextSawAlive = alive(pidAtFail); return 'next'; });
  const r = await first;
  const took = Date.now() - t0;
  assert.equal(r.ok, false); assert.equal(r.reason, 'timeout'); assert.equal(r.partial, false); assert.equal(r.error, '命令行 1 秒内没有完成');
  assert.ok(took >= 780 && took < 4500, `用时 ${took}ms`);
  assert.equal(aliveAtFail, false, 'rewind 返回失败时进程应已终止');
  assert.equal(await second, 'next'); assert.equal(nextSawAlive, false);
  assert.equal(nfr.sideRewindRunningCount(), 0);
});

await check('真还原挂住:预演正常、真还原到点 → timeout 且 partial:true;之后再调 rewind 直接按超时失败、不再发请求', async () => {
  const u = rid();
  const out = await side({ env: envFor('hang-real'), timeoutMs: 1500 }, async (rewind) => {
    const pre = await rewind(u, { dryRun: true });
    const real = await rewind(u, { dryRun: false });
    const again = await rewind(u, { dryRun: true });
    return { pre, real, again, pid: lastPid() };
  });
  assert.equal(out.pre.ok, true);
  assert.equal(out.real.reason, 'timeout'); assert.equal(out.real.partial, true);
  assert.equal(out.again.reason, 'timeout'); assert.equal(out.again.partial, false);
  assert.equal(eventsOf(out.pid).filter((e) => e.subtype === 'rewind_files').length, 2, '超时后不再发请求');
  assert.equal(alive(out.pid), false);
});

await check('调用方中止:挂住时 signal 中止 → aborted、进程已终止;调用前已中止 → 不起进程,rewind 直接 aborted', async () => {
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 300);
  const t0 = Date.now();
  const r = await side({ env: envFor('hang'), signal: ac.signal }, async (rewind) => ({ r: await rewind(rid(), { dryRun: false }), pid: lastPid() }));
  assert.equal(r.r.reason, 'aborted'); assert.equal(r.r.partial, true, '真还原请求已发出'); assert.equal(r.r.error, '操作已取消');
  assert.ok(Date.now() - t0 < 4000);
  assert.equal(alive(r.pid), false);
  const before = launches().length;
  const pre = new AbortController(); pre.abort();
  const r2 = await side({ signal: pre.signal }, (rewind) => rewind(rid(), { dryRun: true }));
  assert.equal(r2.reason, 'aborted'); assert.equal(r2.partial, false);
  assert.equal(launches().length, before, '已中止时不起进程');
});

await check('名额上限 2:两个在跑时第三个立即 { busy:true }、不起进程、不调 work;空出一个后又能起', async () => {
  const acs = [new AbortController(), new AbortController()];
  const hold = acs.map((ac) => side({ env: envFor('hang'), signal: ac.signal, timeoutMs: 20000 }, (rewind) => rewind(rid(), { dryRun: true })));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(nfr.sideRewindRunningCount(), 2);
  const before = launches().length;
  let called = false;
  assert.deepEqual(await side({}, async () => { called = true; }), { busy: true });
  assert.equal(called, false); assert.equal(launches().length, before);
  acs[0].abort(); await hold[0];
  assert.equal(nfr.sideRewindRunningCount(), 1);
  assert.equal((await side({}, (rewind) => rewind(rid(), { dryRun: true }))).ok, true);
  acs[1].abort(); await hold[1];
  assert.equal(nfr.sideRewindRunningCount(), 0);
});

await check('收尾:结束输入后不肯退出 → 3 秒后中止,返回时进程已终止;收到请求就退出 / 启动即崩 → 立即按 exited 失败(不等 10 秒),真还原 partial:true', async () => {
  const t0 = Date.now();
  const s = await side({ env: envFor('stuck-exit') }, async (rewind) => ({ r: await rewind(rid(), { dryRun: true }), pid: lastPid() }));
  const took = Date.now() - t0;
  assert.equal(s.r.ok, true); assert.ok(took >= 2900 && took < 8000, `用时 ${took}ms`);
  assert.equal(alive(s.pid), false);
  const t1 = Date.now();
  const e = await side({ env: envFor('exit-on-rewind') }, (rewind) => rewind(rid(), { dryRun: false }));
  assert.equal(e.ok, false); assert.ok(['exited', 'cli-error'].includes(e.reason), e.reason); assert.equal(e.partial, true);
  const c = await side({ env: envFor('crash') }, (rewind) => rewind(rid(), { dryRun: true }));
  assert.equal(c.ok, false); assert.ok(['exited', 'cli-error'].includes(c.reason), c.reason); assert.equal(c.partial, false);
  assert.ok(Date.now() - t1 < 6000, '不应等到 10 秒限时');
});

await check('参数不合格抛 TypeError、不起进程;rewind 的编号与 dryRun 不合格同样抛;源码:选项字面量与默认 10 秒、名额 2', async () => {
  const before = launches().length;
  await assert.rejects(side({ sessionId: 'abc' }, async () => {}), TypeError);
  await assert.rejects(side({ cwd: 'relative/ws' }, async () => {}), TypeError);
  await assert.rejects(side({}, null), TypeError);
  assert.equal(launches().length, before);
  await side({}, async (rewind) => {
    await assert.rejects(rewind('../x', { dryRun: true }), TypeError);
    await assert.rejects(rewind(rid(), { dryRun: 'yes' }), TypeError);
    await assert.rejects(rewind(rid()), TypeError);
  });
  const src = fs.readFileSync(path.join(ROOT, 'server', 'services', 'native-file-rewind.js'), 'utf8');
  const lit = src.slice(src.indexOf('const options = {'), src.indexOf('};', src.indexOf('const options = {')));
  for (const s of ['resume: sessionId,', 'enableFileCheckpointing: true,', 'settingSources: [],', 'strictMcpConfig: true,', 'mcpServers: {},', 'cwd,']) assert.ok(lit.includes(s), s);
  for (const s of ['resumeSessionAt', 'resumeDropsTurn', 'forkSession']) assert.ok(!lit.includes(s), s);
  assert.equal(nfr.SIDE_REWIND_TIMEOUT_MS, 10000); assert.equal(nfr.SIDE_REWIND_MAX, 2);
});

// ── ② chat.js:rewindFilesOnLiveSlot(假进程表)、会话锁复查的接线、源码守卫 ──
const chat = await import('../../server/routes/chat.js'); // 载入即给会话锁配上复查依赖(覆盖上面用例里的假依赖)
const SID_L = 'b2280000-0000-4000-8000-000000000001';
const U = 'c2280000-0000-4000-8000-000000000001';
function fakeSlot(over = {}, rewindFiles) {
  const calls = [];
  const rf = rewindFiles || (async () => { return { canRewind: true, filesChanged: ['/w/a.txt'], insertions: 1, deletions: 0 }; });
  const slot = { sessionId: SID_L, idle: true, exitCode: null, closing: false, pumpEnded: false, input: { isClosed: () => false }, query: { rewindFiles: (...a) => { calls.push(a); return rf(...a); } }, ...over };
  return { slot, calls };
}
const procsOf = (...slots) => new Map(slots.map((s, i) => [`p${i}`, s]));
const live = (procs, dryRun, over = {}) => chat.rewindFilesOnLiveSlot(SID_L, U, { dryRun, procs, closeSession: async () => {}, ...over });

await check('常驻进程·没有可用进程 → null(不发请求):没有进程、别的会话、已退出、关闭中、输入已关、没有 rewindFiles', async () => {
  assert.equal(await live(procsOf(), true), null);
  for (const over of [{ sessionId: 'b2280000-0000-4000-8000-0000000000ff' }, { exitCode: 0 }, { closing: true }, { input: { isClosed: () => true } }, { query: {} }]) {
    const { slot, calls } = fakeSlot(over);
    assert.equal(await live(procsOf(slot), true), null, JSON.stringify(Object.keys(over)));
    assert.equal(await live(procsOf(slot), false), null);
    assert.equal(calls.length, 0);
  }
});

await check('常驻进程·空闲可用:预演与真还原都经控制通道,参数照传、结果统一形态;回合在跑:预演照用这个进程,真还原回 running 且不发请求', async () => {
  const { slot, calls } = fakeSlot();
  assert.deepEqual(await live(procsOf(slot), true), { ok: true, result: { canRewind: true, filesChanged: ['/w/a.txt'], insertions: 1, deletions: 0, skippedLinks: 0 } });
  assert.equal((await live(procsOf(slot), false)).ok, true);
  assert.deepEqual(calls, [[U, { dryRun: true }], [U, { dryRun: false }]]);
  const busy = fakeSlot({ idle: false });
  assert.equal((await live(procsOf(busy.slot), true)).ok, true, '回合在跑时预演照做');
  assert.deepEqual(await live(procsOf(busy.slot), false), { ok: false, kind: 'running' });
  const idle2 = fakeSlot();
  assert.deepEqual(await live(procsOf(idle2.slot, busy.slot), false), { ok: false, kind: 'running' }, '有一个不空闲就不真还原');
  assert.equal(idle2.calls.length, 0); assert.equal(busy.calls.length, 1);
});

await check('常驻进程·命令行拒绝:没有备份的原文 → canRewind:false;其余 → cli-error(真还原 partial:true),不关进程', async () => {
  let closed = 0;
  const miss = fakeSlot({}, async () => { throw new Error('No file checkpoint found for this message.'); });
  assert.deepEqual(await live(procsOf(miss.slot), false, { closeSession: async () => { closed++; } }), { ok: true, result: { canRewind: false, error: 'No file checkpoint found for this message.', filesChanged: [], insertions: 0, deletions: 0, skippedLinks: 0 } });
  const err = fakeSlot({}, async () => { throw new Error('EACCES somewhere'); });
  const r = await live(procsOf(err.slot), false, { closeSession: async () => { closed++; } });
  assert.equal(r.reason, 'cli-error'); assert.equal(r.partial, true);
  assert.equal((await live(procsOf(err.slot), true)).partial, false);
  assert.equal(closed, 0);
});

await check('常驻进程·超时与调用方中止:先关掉本会话进程并等它退出,再返回失败(真还原 partial:true);调用前已中止 → 不发请求', async () => {
  const hang = fakeSlot({}, () => new Promise(() => {}));
  const order = [];
  const closeSession = async (sid) => { order.push(`close-start:${sid}`); await new Promise((r) => setTimeout(r, 80)); order.push('close-end'); };
  const t0 = Date.now();
  const r = await live(procsOf(hang.slot), false, { timeoutMs: 150, closeSession });
  order.push('returned');
  assert.equal(r.reason, 'timeout'); assert.equal(r.partial, true);
  assert.ok(Date.now() - t0 >= 220, '应等关进程做完');
  assert.deepEqual(order, [`close-start:${SID_L}`, 'close-end', 'returned']);
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 50);
  const a = await live(procsOf(hang.slot), true, { signal: ac.signal, closeSession });
  assert.equal(a.reason, 'aborted'); assert.equal(a.partial, false);
  const pre = new AbortController(); pre.abort();
  const before = hang.calls.length;
  assert.equal((await live(procsOf(hang.slot), true, { signal: pre.signal, closeSession })).reason, 'aborted');
  assert.equal(hang.calls.length, before, '已中止时不发请求');
  await assert.rejects(chat.rewindFilesOnLiveSlot('bad', U, { dryRun: true }), TypeError);
  await assert.rejects(chat.rewindFilesOnLiveSlot(SID_L, '../x', { dryRun: true }), TypeError);
  await assert.rejects(chat.rewindFilesOnLiveSlot(SID_L, U, {}), TypeError);
  assert.equal(chat.LIVE_REWIND_TIMEOUT_MS, 10000);
});

await check('会话锁接线(chat.js 载入时配好):没有进程、没有登记 → 照做;命令行登记里有本后端以外的存活进程用这个会话 → 409 SESSION_IN_USE', async () => {
  const sid = 'd2280000-0000-4000-8000-000000000001';
  const file = path.join(tmp, '.claude', 'projects', '-ws', `${sid}.jsonl`);
  assert.equal(await withSessionOp(file, 'rewind-files', async () => 'ran'), 'ran');
  const regDir = path.join(tmp, '.claude', 'sessions');
  fs.mkdirSync(regDir, { recursive: true });
  fs.writeFileSync(path.join(regDir, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: sid, startedAt: Date.now() }));
  assert.equal((await withSessionOp(file, 'rewind-preview', async () => 'ran')).code, 'SESSION_IN_USE');
  assert.equal(await withSessionOp(file, 'send', async () => 'sent'), 'sent', '发送不查登记');
});

await check('源码守卫:enableFileCheckpointing: true 写在 chat.js 起进程的 options 字面量里(不在条件分支里),且不进 chatCompatKey', async () => {
  const src = fs.readFileSync(path.join(ROOT, 'server', 'routes', 'chat.js'), 'utf8');
  const i = src.indexOf('const options = {\n    model,');
  assert.ok(i > 0, '找不到起进程的 options 字面量');
  const end = src.indexOf('\n  };\n', i);
  const lit = src.slice(i, end);
  assert.ok(end > i && lit.length < 9000, '字面量区间定位失真');
  assert.match(lit, /\n {4}enableFileCheckpointing: true,\n/, '须是字面量第一层的一项');
  const k = src.indexOf('function chatCompatKey(');
  const kEnd = src.indexOf('\n}\n', k);
  assert.ok(k > 0 && kEnd > k);
  assert.ok(!src.slice(k, kEnd).includes('enableFileCheckpointing'), '恒定常量,不进复用键');
});

fs.rmSync(tmp, { recursive: true, force: true }); // 只删本次 mkdtemp 建的临时目录
const failed = results.filter((ok) => !ok).length;
console.log(`\ncheck-r228-native-rewind: ${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
