// check-r217-probe:server/services/rewind-probe.js 单测(r217 S4;接口 3.0.5、3.7)。
// node tests/unit/check-r217-probe.mjs
// 经真实开发包 query() 起一个本文件写出的假命令行(只说 stream-json 的 initialize 控制请求;按环境变量 R217_PROBE_MODE 接受、
// 输出拒绝结果并退出、报不认参数、挂住不应答、接受后不肯退出、直接崩)。不起真实命令行、不连网;HOME 指向 mkdtemp 临时目录。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r217-probe-')));
process.env.HOME = tmp; process.env.USERPROFILE = tmp; process.env.CGUI_DISABLE_FILE_WATCHER = '1';
for (const k of Object.keys(process.env)) if (k.startsWith('ANTHROPIC_')) delete process.env[k];
const probe = await import('../../server/services/rewind-probe.js');
const br = await import('../../server/utils/session-branch.js');

const FAKE = path.join(tmp, 'fake-claude.mjs');
const LOG = path.join(tmp, 'launch.jsonl');
const WS = path.join(tmp, 'ws');
fs.mkdirSync(WS, { recursive: true });
// r249a:起命令行前要求工作目录已信任;夹具目录是这里新建的,先记成已信任(只写 CC-GUI 自己的记录,不调真实命令行)
await (await import('./helpers/pretrust.mjs')).pretrustInProcess(WS);
fs.writeFileSync(FAKE, `import fs from 'node:fs';
import readline from 'node:readline';
const mode = process.env.R217_PROBE_MODE || 'accept';
fs.appendFileSync(${JSON.stringify(LOG)}, JSON.stringify({ pid: process.pid, argv: process.argv.slice(2), cwd: process.cwd(), hostVar: process.env.CLAUDE_CODE_R217_HOST_MARK ?? null, quiet: ['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'DISABLE_TELEMETRY', 'DISABLE_ERROR_REPORTING', 'DISABLE_AUTOUPDATER'].map((k) => process.env[k] ?? null), keepVar: process.env.R217_KEEP_MARK ?? null }) + '\\n');
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
if (mode.startsWith('reject:')) {
  const text = mode.slice(7);
  process.stderr.write(text + '\\n');
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: '', errors: [text], session_id: 'x' }) + '\\n', () => process.exit(1));
} else if (mode === 'unknown') {
  process.stderr.write("error: unknown option '--resume-session-at'\\n", () => process.exit(1));
} else if (mode === 'crash') {
  process.stderr.write('boom\\n', () => process.exit(3));
} else {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    let msg; try { msg = JSON.parse(line); } catch { return; }
    if (msg.type !== 'control_request' || mode === 'hang') return;
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { commands: [] } } });
  });
  rl.on('close', () => { if (mode === 'stuck-exit') { setInterval(() => {}, 1000); return; } process.exit(0); });
}
`);

const results = [];
async function check(name, fn) {
  try { await fn(); results.push(true); console.log(`  ok  ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 4).join('\n       ')}`); }
}
const rid = () => crypto.randomUUID();
const envFor = (mode) => ({ PATH: process.env.PATH, HOME: tmp, R217_PROBE_MODE: mode });
const launches = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const lastLaunch = () => launches().at(-1);
const argHas = (argv, flag, value) => argv.includes(`${flag}=${value}`) || argv.some((a, i) => a === flag && argv[i + 1] === value);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function goneSoon(pid) { for (let i = 0; i < 40 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50)); return !alive(pid); }
const run = (over) => probe.runRewindProbe({ sessionId: rid(), cwd: WS, claudePath: FAKE, forkAtUuid: rid(), dropsTurnUuid: rid(), ...over });

await check('接受:初始化正常返回 → { accepted:true };续接参数、工作目录照传,不带 resumeDropsTurn 时不出现该参数;进程已退出', async () => {
  const sid = rid(); const at = rid(); const drops = rid();
  assert.deepEqual(await run({ sessionId: sid, forkAtUuid: at, dropsTurnUuid: drops, env: envFor('accept') }), { accepted: true });
  const l = lastLaunch();
  assert.ok(argHas(l.argv, '--resume', sid) && argHas(l.argv, '--resume-session-at', at) && argHas(l.argv, '--resume-drops-turn', drops), l.argv.join(' '));
  assert.ok(l.argv.includes('--strict-mcp-config'), '带 strictMcpConfig');
  assert.equal(l.cwd, WS);
  assert.ok(await goneSoon(l.pid), '接受后结束输入,进程应退出');
  assert.deepEqual(await run({ dropsTurnUuid: null, env: envFor('accept') }), { accepted: true });
  assert.ok(!lastLaunch().argv.some((a) => a.startsWith('--resume-drops-turn')), '不带要丢弃的提问时不传该参数');
});
await check('不给 env 时用 cleanChildEnv():宿主会话的 CLAUDE_CODE_* 变量不漏给校验进程', async () => {
  process.env.CLAUDE_CODE_R217_HOST_MARK = 'host-session'; process.env.R217_PROBE_MODE = 'accept';
  try { assert.deepEqual(await run({ env: undefined }), { accepted: true }); } finally { delete process.env.CLAUDE_CODE_R217_HOST_MARK; delete process.env.R217_PROBE_MODE; }
  assert.equal(lastLaunch().hostVar, null);
});
await check('环境另加四项关掉非必要联网(遥测、错误上报、自动更新):给了 env 时原有键不丢、调用方的对象不被改;不给 env 时同样带上', async () => {
  const env = { ...envFor('accept'), R217_KEEP_MARK: 'keep-1' };
  const before = JSON.stringify(env);
  assert.deepEqual(await run({ env }), { accepted: true });
  let l = lastLaunch();
  assert.deepEqual(l.quiet, ['1', '1', '1', '1'], '四项都应为 1');
  assert.equal(l.keepVar, 'keep-1', '原有键应照传');
  assert.equal(JSON.stringify(env), before, '调用方传入的 env 不应被改');
  assert.deepEqual(await run({}), { accepted: true });
  l = lastLaunch();
  assert.deepEqual(l.quiet, ['1', '1', '1', '1'], 'cleanChildEnv 剥掉之后也应补上');
});
await check('拒绝:三种 drops-turn 文案与 No message found 原样进 resultErrors[0],按 3.1.4 分类;进程已退出', async () => {
  const at = rid();
  const texts = [
    `Resume rejected by --resume-drops-turn: resuming at ${at} would discard entries not attributable to turn x: range contains a user entry not attributable to the declared turn; entry 2 [type=user, uuid=y]`,
    `Resume rejected by --resume-drops-turn: resuming at ${at} would discard entries not attributable to turn x: range contains absorbed queued content; entry 3 [type=attachment (queued_command), uuid=z]`,
    `Resume rejected by --resume-drops-turn: resuming at ${at} would discard entries not attributable to turn x: range does not start with the declared turn prompt; first discarded entry 0 [type=attachment (queued_command), uuid=z]`,
  ];
  for (const text of texts) {
    const r = await run({ forkAtUuid: at, env: envFor(`reject:${text}`) });
    assert.equal(r.accepted, false); assert.equal(r.timedOut, false); assert.equal(r.resultErrors[0], text);
    assert.equal(br.classifyRewindFailure({ ...r, forkAtBeforeLastSegment: false }).code, 'SESSION_REWIND_REJECTED');
    assert.ok(await goneSoon(lastLaunch().pid));
  }
  const nomsg = `No message found with message.uuid of: ${at}`;
  const r = await run({ forkAtUuid: at, env: envFor(`reject:${nomsg}`) });
  assert.equal(r.resultErrors[0], nomsg);
  assert.equal(br.classifyRewindFailure({ ...r, forkAtBeforeLastSegment: true }).code, 'SESSION_REWIND_BEFORE_COMPACT');
  assert.equal(br.classifyRewindFailure({ ...r, forkAtBeforeLastSegment: false }).code, 'SESSION_REWIND_MISMATCH');
});
await check('不认参数(旧命令行):标准错误尾部带 unknown option → 分类为 SESSION_REWIND_UNSUPPORTED;启动即崩 → 拒绝、未确认', async () => {
  const r = await run({ env: envFor('unknown') });
  assert.equal(r.accepted, false); assert.match(r.stderrTail, /unknown option '--resume-session-at'/);
  assert.equal(br.classifyRewindFailure({ ...r, forkAtBeforeLastSegment: false }).code, 'SESSION_REWIND_UNSUPPORTED');
  const c = await run({ env: envFor('crash') });
  assert.equal(c.accepted, false); assert.equal(c.timedOut, false); assert.ok(c.errorText.length > 0, '报错文字不为空');
  assert.equal(br.classifyRewindFailure({ ...c, forkAtBeforeLastSegment: false }).code, 'SESSION_REWIND_UNCONFIRMED');
});
await check('初始化没应答:到 timeoutMs 中止、timedOut:true、进程被杀掉(用 800ms 代替 20 秒)', async () => {
  const t0 = Date.now();
  const r = await run({ env: envFor('hang'), timeoutMs: 800 });
  const took = Date.now() - t0;
  assert.equal(r.accepted, false); assert.equal(r.timedOut, true); assert.ok(took >= 780 && took < 4500, `用时 ${took}ms`);
  assert.equal(br.classifyRewindFailure({ ...r, forkAtBeforeLastSegment: false }).code, 'SESSION_REWIND_UNCONFIRMED');
  assert.ok(await goneSoon(lastLaunch().pid), '超时后进程应被中止');
});
await check('接受后结束输入却不退出:最多等 3 秒再中止,结论仍是接受', async () => {
  const t0 = Date.now();
  assert.deepEqual(await run({ env: envFor('stuck-exit') }), { accepted: true });
  const took = Date.now() - t0;
  assert.ok(took >= 2900 && took < 8000, `用时 ${took}ms`);
  assert.ok(await goneSoon(lastLaunch().pid), '中止后进程应退出');
});
await check('参数不合格直接拒绝(TypeError),不起进程;源码:默认 20 秒、不加载设置、不起 MCP', async () => {
  const before = launches().length;
  for (const bad of [{ sessionId: 'abc' }, { forkAtUuid: '../x' }, { forkAtUuid: null }, { dropsTurnUuid: 'a b' }]) {
    await assert.rejects(run({ env: envFor('accept'), ...bad }), TypeError, JSON.stringify(bad));
  }
  assert.equal(launches().length, before);
  const src = fs.readFileSync(path.join(HERE, '..', '..', 'server', 'services', 'rewind-probe.js'), 'utf8');
  assert.ok(src.includes('timeoutMs = 20000 }'), '默认超时 20000ms');
  for (const s of ['settingSources: [],', 'strictMcpConfig: true,', 'mcpServers: {},', 'resume: sessionId,', 'resumeSessionAt: forkAtUuid,']) assert.ok(src.includes(s), s);
});

// ── 校验进程限流(安全审计):runRewindProbe 的调用方中止 + createProbeGate(桩替身代替真进程)──
await check('调用方中止:挂住时 signal 中止 → 拒绝且 aborted:true、进程被杀掉;调用前已中止 → 不起进程', async () => {
  const ac = new AbortController();
  const t0 = Date.now();
  setTimeout(() => ac.abort(), 400);
  const r = await run({ env: envFor('hang'), signal: ac.signal });
  const took = Date.now() - t0;
  assert.equal(r.accepted, false); assert.equal(r.aborted, true); assert.equal(r.timedOut, false);
  assert.ok(took >= 380 && took < 4500, `用时 ${took}ms`);
  assert.ok(await goneSoon(lastLaunch().pid), '中止后进程应退出');
  const before = launches().length;
  const pre = new AbortController(); pre.abort();
  const r2 = await run({ env: envFor('accept'), signal: pre.signal });
  assert.equal(r2.accepted, false); assert.equal(r2.aborted, true);
  assert.equal(launches().length, before, '已中止时不应起进程');
});

// 桩替身:每次调用记下参数并挂起,由用例手动给结论
function stubRunner() {
  const calls = [];
  const runStub = (args) => new Promise((resolve) => { calls.push({ args, resolve }); });
  return { calls, runStub };
}
const tick = () => new Promise((r) => setTimeout(r, 0));
const ARGS = { sessionId: 'x' };

await check('闸门·合并:同一合并键的两个并发请求只起一次、拿到同一个结果;结束后同键再来另起;键不同(文件版本变了)各起各的', async () => {
  const { calls, runStub } = stubRunner();
  const gate = probe.createProbeGate({ run: runStub, max: 2 });
  const p1 = gate.probe('k|v1', ARGS); const p2 = gate.probe('k|v1', ARGS);
  await tick();
  assert.equal(calls.length, 1, '同键只应起一次');
  assert.ok(calls[0].args.signal instanceof AbortSignal, 'run 收到闸门的中止信号');
  const verdict = { accepted: true };
  calls[0].resolve(verdict);
  assert.equal(await p1, verdict); assert.equal(await p2, verdict);
  await tick();
  assert.equal(gate.runningCount(), 0);
  const p3 = gate.probe('k|v1', ARGS); const p4 = gate.probe('k|v2', ARGS);
  await tick();
  assert.equal(calls.length, 3, '结束后同键另起一次、不同键各起一次');
  calls[1].resolve({ accepted: true }); calls[2].resolve({ accepted: false, resultErrors: ['x'] });
  assert.deepEqual(await p3, { accepted: true }); assert.deepEqual(await p4, { accepted: false, resultErrors: ['x'] });
});

await check('闸门·上限 2:第 3 个不同键的预览立即 busy、不起进程;提交排队,名额空出后接着起;排队到点仍没有名额 → busy;run 抛错时名额照样还回', async () => {
  const { calls, runStub } = stubRunner();
  const gate = probe.createProbeGate({ run: runStub, max: 2 });
  const a = gate.probe('a', ARGS); const b = gate.probe('b', ARGS);
  await tick();
  assert.equal(calls.length, 2); assert.equal(gate.runningCount(), 2);
  assert.deepEqual(await gate.probe('c', ARGS), { accepted: false, busy: true });
  assert.equal(calls.length, 2, '没有名额的预览不应起进程');
  const t0 = Date.now();
  assert.deepEqual(await gate.probe('d', ARGS, { waitMs: 150 }), { accepted: false, busy: true });
  assert.ok(Date.now() - t0 >= 140, '排队应等到上限');
  assert.equal(calls.length, 2);
  const queued = gate.probe('e', ARGS, { waitMs: 5000 });
  await tick();
  assert.equal(calls.length, 2, '排队中不应起进程');
  calls[0].resolve({ accepted: true });
  assert.deepEqual(await a, { accepted: true });
  await tick();
  assert.equal(calls.length, 3, '名额空出后排队的接着起'); assert.equal(gate.runningCount(), 2, '名额直接交给排队的,总数不变');
  calls[2].resolve({ accepted: true }); calls[1].resolve({ accepted: true });
  await queued; await b; await tick();
  assert.equal(gate.runningCount(), 0);
  const boom = probe.createProbeGate({ run: async () => { throw new TypeError('bad'); }, max: 1 });
  await assert.rejects(boom.probe('z', ARGS), TypeError);
  await tick();
  assert.equal(boom.runningCount(), 0, '抛错后名额应还回');
});

await check('闸门·断开中止:合并的两个请求先走一个 → 它立即 detached、进程不中止;都走了 → 中止进程并让出合并键;不带 signal 的请求(提交)在等时不中止', async () => {
  const { calls, runStub } = stubRunner();
  const gate = probe.createProbeGate({ run: runStub, max: 2 });
  const sa = new AbortController(); const sb = new AbortController();
  const pa = gate.probe('k', ARGS, { signal: sa.signal }); const pb = gate.probe('k', ARGS, { signal: sb.signal });
  await tick();
  assert.equal(calls.length, 1);
  const runSignal = calls[0].args.signal;
  sa.abort();
  assert.deepEqual(await pa, { accepted: false, detached: true });
  assert.equal(runSignal.aborted, false, '还有请求在等,不应中止');
  sb.abort();
  assert.deepEqual(await pb, { accepted: false, detached: true });
  assert.equal(runSignal.aborted, true, '都走了应中止进程');
  assert.equal(gate.runningCount(), 1, '进程退出前仍占名额');
  const again = gate.probe('k', ARGS);
  await tick();
  assert.equal(calls.length, 2, '合并键已让出,同参另起');
  calls[0].resolve({ accepted: false, aborted: true }); calls[1].resolve({ accepted: true });
  assert.deepEqual(await again, { accepted: true });
  const sc = new AbortController();
  const commit = gate.probe('m', ARGS); const pv = gate.probe('m', ARGS, { signal: sc.signal });
  await tick();
  sc.abort();
  assert.deepEqual(await pv, { accepted: false, detached: true });
  assert.equal(calls[2].args.signal.aborted, false, '提交还在等,不应中止');
  calls[2].resolve({ accepted: true });
  assert.deepEqual(await commit, { accepted: true });
  const pre = new AbortController(); pre.abort();
  assert.deepEqual(await gate.probe('n', ARGS, { signal: pre.signal }), { accepted: false, detached: true });
  assert.equal(calls.length, 3, '已断开的请求不应起进程');
});

fs.rmSync(tmp, { recursive: true, force: true }); // 只删本次 mkdtemp 建的临时目录
const failed = results.filter((ok) => !ok).length;
console.log(`\ncheck-r217-probe: ${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
