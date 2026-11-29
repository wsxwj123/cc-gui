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

fs.rmSync(tmp, { recursive: true, force: true }); // 只删本次 mkdtemp 建的临时目录
const failed = results.filter((ok) => !ok).length;
console.log(`\ncheck-r217-probe: ${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
