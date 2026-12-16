// check-r217-submit-recheck:回退提交里校验返回之后、关进程之前再查一次回合在跑(r217 安全审计后续;接口 3.1.3 第 6a、6b 步)。
// node tests/unit/check-r217-submit-recheck.mjs(全部落在临时目录;不起真命令行、不连网络)
// 白盒:驱动真实 session-history 路由。它对 chat.js 的引入换成本文件的桩(进程列表、关进程由用例控制);rewind-probe.js 对开发包
// 的引入换成桩(初始化正常返回 = 接受,用例可让它在返回之前把这个会话标成「有回合在跑」)。读历史仍用真开发包。
//   R1 对照:校验期间没有回合开始 → 200、关了进程、写了回退点(证明桩搭得对、下一例的 409 不是别处来的)
//   R2 校验期间回合开始 → 409 SESSION_RUNNING(文案同 6a),没关进程、没有回退点文件;校验确实跑过(不是 6a 拦下的)
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { registerHooks } from 'node:module';

const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'cgui-r217-recheck-')));
const HOME = join(TMP, 'home'); const WORK = join(TMP, 'work');
for (const d of [join(HOME, '.claude', 'projects'), join(HOME, '.claude-gui'), WORK]) mkdirSync(d, { recursive: true });
process.env.HOME = HOME; process.env.USERPROFILE = HOME; process.env.CGUI_DISABLE_FILE_WATCHER = '1';
for (const k of Object.keys(process.env)) if (/^ANTHROPIC_/.test(k)) delete process.env[k];

const procs = []; const closed = []; const probed = [];
let turnStartsDuringProbe = false;
globalThis.__r217Recheck = { procs, closed };
globalThis.__r217ProbeQuery = ({ prompt, options }) => {
  probed.push(options.resume);
  return {
    async *[Symbol.asyncIterator]() { for await (const _ of prompt) { /* 流式输入,不推消息 */ } },
    async initializationResult() {
      if (turnStartsDuringProbe) procs.push({ pid: 4242, sessionId: options.resume, exitCode: null, idle: false, turnRunning: true });
      return { commands: [] };
    },
  };
};
const CHAT_STUB = 'data:text/javascript,' + encodeURIComponent([
  'export const getActiveChatProcesses = () => globalThis.__r217Recheck.procs;',
  'export async function closePersistentForSession(sid) { globalThis.__r217Recheck.closed.push(sid); }',
  'export const rewindProbeLaunch = () => ({ env: { PATH: process.env.PATH, HOME: process.env.HOME }, claudePath: undefined });',
  'export const cleanChildEnv = () => ({ PATH: process.env.PATH });',
  'export const safeModelArg = (m) => m;',
  'export function claudeSpawn() { throw new Error("本用例不该起命令行"); }',
].join('\n'));
const SDK_STUB = 'data:text/javascript,' + encodeURIComponent('export function query(args) { return globalThis.__r217ProbeQuery(args); }\n');
registerHooks({
  resolve(specifier, context, nextResolve) {
    const parent = context.parentURL || '';
    if (specifier === './chat.js' && /\/server\/routes\/session-history\.js$/.test(parent)) return { url: CHAT_STUB, shortCircuit: true };
    if (specifier === '@anthropic-ai/claude-agent-sdk' && /\/server\/services\/rewind-probe\.js$/.test(parent)) return { url: SDK_STUB, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const PH = WORK.replace(/[^A-Za-z0-9]/g, '-');
const PROJ = join(HOME, '.claude', 'projects', PH);
mkdirSync(PROJ, { recursive: true });
const pointFile = (sid) => join(HOME, '.claude-gui', 'rewind-points', `${sid}.json`);
let clock = Date.parse('2026-11-30T00:00:00.000Z');
const ts = () => new Date((clock += 1000)).toISOString();
function writeTwoTurns(sid) {
  const base = { isSidechain: false, userType: 'external', entrypoint: 'cli', cwd: WORK, sessionId: sid, version: '2.1.331', gitBranch: '' };
  const user = (uuid, parent, text) => ({ ...base, parentUuid: parent, promptId: randomUUID(), type: 'user', message: { role: 'user', content: text }, uuid, timestamp: ts() });
  const asst = (uuid, parent, text) => ({ ...base, parentUuid: parent, type: 'assistant', uuid, timestamp: ts(), message: { id: `msg_${uuid}`, type: 'message', role: 'assistant', model: 'r217-model', content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: 1 } } });
  const [u1, a1, u2, a2] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const recs = [user(u1, null, '问1'), asst(a1, u1, '答1'), user(u2, a1, '问2'), asst(a2, u2, '答2')];
  writeFileSync(join(PROJ, `${sid}.jsonl`), `${recs.map((r) => JSON.stringify(r)).join('\n')}\n`);
  return { u2, a1 };
}

const { default: express } = await import('express');
const hist = await import('../../server/routes/session-history.js');
// r249a:夹具工作区 WORK 事先记成已信任(只写 CC-GUI 自己的记录),否则提交回 403 WORKSPACE_NOT_TRUSTED
await (await import('./helpers/pretrust.mjs')).pretrustInProcess(WORK);
const app = express();
app.use(express.json());
app.use('/api', hist.default);
let server; let port;
for (let p = 6896; p >= 6850 && !server; p--) {
  server = await new Promise((r) => { const s = app.listen(p, '127.0.0.1'); s.once('listening', () => r(s)).once('error', () => r(null)); });
  if (server) port = p;
}
if (!server) throw new Error('6850-6896 没有空闲端口');
async function trim(sid, body) {
  const r = await fetch(`http://127.0.0.1:${port}/api/sessions/${sid}/trim`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ projectHash: PH, ...body }) });
  return { status: r.status, json: await r.json().catch(() => null) };
}
async function previewThenSubmit(sid, uuid) {
  const pv = await trim(sid, { dryRun: true, uuid });
  assert.equal(pv.status, 200, `预览应 200(${JSON.stringify(pv.json)?.slice(0, 300)})`);
  return trim(sid, { dryRun: false, uuid, previewToken: pv.json.previewToken, baseVersion: pv.json.baseVersion });
}

const results = [];
async function check(name, fn) {
  try { await fn(); results.push(true); console.log(`  ok  ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 4).join('\n       ')}`); }
}

await check('R1 对照:校验期间没有回合开始 → 提交 200,关了本会话的进程,写了回退点', async () => {
  const sid = randomUUID(); const { u2, a1 } = writeTwoTurns(sid);
  turnStartsDuringProbe = false;
  const sub = await previewThenSubmit(sid, u2);
  assert.equal(sub.status, 200, JSON.stringify(sub.json)?.slice(0, 300));
  assert.equal(sub.json.report.forkAtUuid, a1); assert.equal(sub.json.report.dropsTurnUuid, u2);
  assert.ok(probed.includes(sid), '应起过校验'); assert.ok(closed.includes(sid), '应关过本会话的进程');
  assert.ok(existsSync(pointFile(sid)), '应写回退点');
});
await check('R2 校验期间回合开始 → 提交 409 SESSION_RUNNING(文案同 6a),没关进程、没有回退点文件;校验确实跑过', async () => {
  const sid = randomUUID(); const { u2 } = writeTwoTurns(sid);
  turnStartsDuringProbe = true;
  const sub = await previewThenSubmit(sid, u2);
  assert.equal(sub.status, 409, JSON.stringify(sub.json)?.slice(0, 300));
  assert.deepEqual(sub.json, { ok: false, code: 'SESSION_RUNNING', error: '该会话有回合正在运行,请先停止再做历史操作' });
  assert.ok(probed.includes(sid), '409 应来自校验之后的复查(6a 时还没有回合在跑)');
  assert.ok(!closed.includes(sid), '不应关进程');
  assert.equal(existsSync(pointFile(sid)), false, '不应写回退点');
});

await new Promise((r) => server.close(r));
rmSync(TMP, { recursive: true, force: true }); // 只删本次 mkdtemp 建的临时目录
const failed = results.filter((ok) => !ok).length;
console.log(`\ncheck-r217-submit-recheck: ${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
