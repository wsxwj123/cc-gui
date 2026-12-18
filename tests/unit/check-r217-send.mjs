// check-r217-send:发送路径按回退点冷启动续接(r217 S9;接口 3.3)。白盒:驱动真实 chatRoute,SDK 的 query() 换成本文件里的桩
// (按场景吐 init / 结果 / 抛错,'ok' 场景像命令行那样往会话记录里追加提问行与回复);开发包读历史用真的 getSessionMessages。
//   S1 有效回退点(单轮):关掉本会话的常驻空闲进程再冷启动,选项带 resumeSessionAt 与 resumeDropsTurn;这一轮 result 后回退点失效被删
//   S2 有效回退点(多轮,dropsTurnUuid 为 null):只带 resumeSessionAt,不带 resumeDropsTurn
//   S3 回退点无效(末端对不上):两个选项都不带;result 后复查判无效,删
//   S4 init 之前给出错误结果:删回退点;流里先有 cgui_rewind_cleared(detail = errors[0] 前 300 字),再是错误结果
//   S5 init 之前报错退出:删回退点;流里 cgui_rewind_cleared(detail = 报错前 300 字)在错误行之前
//   S6 init 之后给出错误结果(没写记录):不删,流里没有 cgui_rewind_cleared;result 后复查仍有效,留着
// node tests/unit/check-r217-send.mjs(全部落在临时目录;不起真命令行、不连网络)
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, chmodSync, realpathSync, rmSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { registerHooks } from 'node:module';

const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'cgui-r217-send-')));
// 家目录:带 cu-preload 预加载跑时(os.homedir 被换成 CU_TEST_HOME)用同一个目录,否则用临时目录;都不碰真实家目录。
const HOME = process.env.CU_TEST_HOME ? realpathSync(process.env.CU_TEST_HOME) : join(TMP, 'home'); const BIN = join(TMP, 'bin'); const WORK = join(TMP, 'work');
for (const d of [join(HOME, '.claude', 'projects'), join(HOME, '.claude-gui'), BIN, WORK]) mkdirSync(d, { recursive: true });
process.env.HOME = HOME; process.env.USERPROFILE = HOME; process.env.CGUI_DISABLE_FILE_WATCHER = '1';
for (const k of Object.keys(process.env)) if (/^ANTHROPIC_/.test(k)) delete process.env[k];
writeFileSync(join(BIN, 'claude'), '#!/bin/sh\ncase "$1" in\n  --version) echo "2.1.331 (Claude Code)";;\n  --help) echo "Usage: claude [options]";;\nesac\nexit 0\n');
chmodSync(join(BIN, 'claude'), 0o755);
process.env.PATH = `${BIN}:/usr/bin:/bin`;

// 只把 chat.js 对开发包的引入换成桩;session-reader 读历史仍用真开发包。
const STUB = 'data:text/javascript,' + encodeURIComponent(
  'export class AbortError extends Error {}\nexport function query(args) { return globalThis.__r217SendQuery(args); }\n');
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@anthropic-ai/claude-agent-sdk' && /\/server\/routes\/chat\.js$/.test(context.parentURL || '')) return { url: STUB, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const PROJ = join(HOME, '.claude', 'projects', WORK.replace(/[^A-Za-z0-9]/g, '-'));
mkdirSync(PROJ, { recursive: true });
const sessionFile = (sid) => join(PROJ, `${sid}.jsonl`);
const pointFile = (sid) => join(HOME, '.claude-gui', 'rewind-points', `${sid}.json`);
let clock = Date.parse('2026-11-29T00:00:00.000Z');
const ts = () => new Date((clock += 1000)).toISOString();
const leafOf = new Map(); // 会话 → 记录里最后一条回复的编号(桩按它接上没带续接点的新提问)
function row(sid, type, uuid, parentUuid, content) {
  const message = type === 'user' ? { role: 'user', content }
    : { id: `msg_${uuid}`, type: 'message', role: 'assistant', model: 'r217-model', content: [{ type: 'text', text: content }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
  return JSON.stringify({ parentUuid, isSidechain: false, userType: 'external', cwd: WORK, sessionId: sid, version: '2.1.331', type, message, uuid, timestamp: ts() }) + '\n';
}
// 三轮对话:U1 A1 U2 A2 U3 A3
function makeSession() {
  const sid = randomUUID(); const ids = {};
  let parent = null; let text = '';
  for (const n of [1, 2, 3]) {
    ids[`U${n}`] = randomUUID(); ids[`A${n}`] = randomUUID();
    text += row(sid, 'user', ids[`U${n}`], parent, `第${n}问`) + row(sid, 'assistant', ids[`A${n}`], ids[`U${n}`], `第${n}答`);
    parent = ids[`A${n}`];
  }
  writeFileSync(sessionFile(sid), text);
  leafOf.set(sid, parent);
  return { sid, ...ids };
}
function writePoint(sid, { targetUuid, forkAtUuid, dropsTurnUuid, leafUuid }) {
  mkdirSync(join(HOME, '.claude-gui', 'rewind-points'), { recursive: true });
  writeFileSync(pointFile(sid), JSON.stringify({ v: 1, sessionId: sid, projectHash: PROJ.split('/').pop(), targetUuid, kind: 'turn', forkAtUuid, dropsTurnUuid, leafUuid, createdAt: Date.now() }));
}

// ── SDK 桩 ──
const calls = [];
let nextScenario = 'ok';
const LONG = 'x'.repeat(400);
globalThis.__r217SendQuery = ({ prompt, options = {} }) => {
  const record = { options, inputs: [], scenario: nextScenario, inputEnded: false };
  nextScenario = 'ok';
  calls.push(record);
  const sid = options.resume || randomUUID();
  const signal = options.abortController?.signal;
  const aborted = new Promise((resolve) => {
    if (!signal) return;
    if (signal.aborted) resolve({ done: true }); else signal.addEventListener('abort', () => resolve({ done: true }), { once: true });
  });
  const it = prompt[Symbol.asyncIterator]();
  const base = () => ({ session_id: sid, uuid: randomUUID() });
  const result = (isError, errors) => ({ type: 'result', subtype: isError ? 'error_during_execution' : 'success', ...base(), is_error: isError, ...(errors ? { errors } : {}), duration_ms: 1, duration_api_ms: 1, num_turns: 1, result: isError ? '' : '答', total_cost_usd: 0, permission_denials: [], modelUsage: {}, usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
  async function* run() {
    let initSent = false;
    for (;;) {
      const next = await Promise.race([it.next(), aborted]);
      if (next.done) { record.inputEnded = true; return; }
      record.inputs.push(next.value);
      if (record.scenario === 'throw-before-init') throw new Error(`Claude Code process exited with code 1 ${LONG}`);
      if (record.scenario === 'exit-before-init') return; // 不报错、什么事件都不吐就结束
      if (record.scenario === 'error-before-init') { yield result(true, [`No message found with message.uuid of: ${options.resumeSessionAt} ${LONG}`]); return; }
      if (!initSent) {
        initSent = true;
        yield { type: 'system', subtype: 'init', ...base(), cwd: options.cwd, model: options.model, permissionMode: options.permissionMode, tools: [], mcp_servers: [], slash_commands: [], apiKeySource: 'none', claude_code_version: '2.1.331', output_style: 'default' };
      }
      if (record.scenario === 'error-after-init') { yield result(true, ['API Error: 500']); continue; }
      // 像命令行一样先写记录再出结果:提问行接在续接点(或原末端)之后
      const u = next.value.uuid || randomUUID(); const a = randomUUID();
      appendFileSync(sessionFile(sid), row(sid, 'user', u, options.resumeSessionAt || leafOf.get(sid), '新的一问') + row(sid, 'assistant', a, u, '新的一答'));
      leafOf.set(sid, a);
      yield { type: 'assistant', ...base(), parent_tool_use_id: null, message: { id: `msg_${a}`, type: 'message', role: 'assistant', model: options.model, content: [{ type: 'text', text: '新的一答' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } };
      yield result(false);
    }
  }
  const noop = async () => {};
  return Object.assign(run(), { setPermissionMode: noop, setModel: noop, interrupt: noop, stopTask: noop, applyFlagSettings: noop, getContextUsage: async () => ({}), close: () => {} });
};

const { default: express } = await import('express');
const chat = await import('../../server/routes/chat.js');
// r249a:夹具工作区 WORK 事先记成已信任(只写 CC-GUI 自己的记录),否则发送回 403 WORKSPACE_NOT_TRUSTED
await (await import('./helpers/pretrust.mjs')).pretrustInProcess(WORK);
const app = express();
app.use(express.json());
app.use('/api', chat.default);
let server; let port;
for (let p = 6899; p >= 6850 && !server; p--) {
  server = await new Promise((r) => { const s = app.listen(p, '127.0.0.1'); s.once('listening', () => r(s)).once('error', () => r(null)); });
  if (server) port = p;
}
if (!server) throw new Error('6850-6899 没有空闲端口');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, what, ms = 8000) {
  for (const t = Date.now(); Date.now() - t < ms;) { if (await pred()) return; await sleep(25); }
  throw new Error(`等不到:${what}`);
}
async function send(sid, extra = {}) {
  const r = await fetch(`http://127.0.0.1:${port}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: '新的一问', cwd: WORK, sessionId: sid, model: 'r217-model', permissionMode: 'default', keepAlive: true, promptSuggestions: false, messageUuid: randomUUID(), ...extra }) });
  return { status: r.status, body: await r.json().catch(() => null) };
}
// 读这个进程的发送流直到 done(回放未接上时缓冲的行),返回解析后的各行。
async function streamOf(pid) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/chat/${pid}/stream`, { signal: ctrl.signal });
    const text = await r.text();
    return text.split('\n').filter((l) => l.startsWith('data:')).map((l) => { try { return JSON.parse(l.slice(5).trim()); } catch { return null; } }).filter(Boolean);
  } finally { clearTimeout(timer); }
}
const results = [];
async function check(name, fn) {
  try { await fn(); results.push(true); console.log(`  ok  ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 4).join('\n       ')}`); }
}

try {
  await check('S1 有效回退点(单轮):关掉常驻空闲进程后冷启动,带 resumeSessionAt + resumeDropsTurn;result 后回退点被删', async () => {
    const s = makeSession();
    const r1 = await send(s.sid);
    assert.equal(r1.status, 200, JSON.stringify(r1.body));
    await streamOf(r1.body.pid);
    const first = calls.at(-1);
    assert.equal('resumeSessionAt' in first.options, false, '没有回退点时不带');
    writePoint(s.sid, { targetUuid: s.U3, forkAtUuid: s.A2, dropsTurnUuid: s.U3, leafUuid: leafOf.get(s.sid) });
    const before = calls.length;
    const r2 = await send(s.sid);
    assert.equal(r2.status, 200, JSON.stringify(r2.body));
    assert.notEqual(r2.body.reused, true, '有有效回退点时不复用常驻进程');
    assert.equal(calls.length, before + 1, '多出一次冷启动');
    assert.equal(first.inputEnded, true, '原来的常驻空闲进程被关(输入已关)');
    const o = calls.at(-1).options;
    assert.deepEqual([o.resume, o.resumeSessionAt, o.resumeDropsTurn], [s.sid, s.A2, s.U3]);
    const lines = await streamOf(r2.body.pid);
    assert.equal(lines.some((l) => l.type === 'cgui_rewind_cleared'), false);
    await waitFor(() => !existsSync(pointFile(s.sid)), '这一轮 result 后回退点文件被删');
  });

  await check('S2 有效回退点(多轮):只带 resumeSessionAt,不带 resumeDropsTurn', async () => {
    const s = makeSession();
    writePoint(s.sid, { targetUuid: s.U2, forkAtUuid: s.A1, dropsTurnUuid: null, leafUuid: s.A3 });
    const r = await send(s.sid);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const o = calls.at(-1).options;
    assert.equal(o.resumeSessionAt, s.A1);
    assert.equal('resumeDropsTurn' in o, false);
    await streamOf(r.body.pid);
    await waitFor(() => !existsSync(pointFile(s.sid)), '回退点文件被删');
  });

  await check('S3 回退点无效(末端对不上):两个选项都不带;result 后复查判无效,删', async () => {
    const s = makeSession();
    writePoint(s.sid, { targetUuid: s.U3, forkAtUuid: s.A2, dropsTurnUuid: s.U3, leafUuid: randomUUID() });
    const r = await send(s.sid);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const o = calls.at(-1).options;
    assert.deepEqual(['resumeSessionAt' in o, 'resumeDropsTurn' in o], [false, false]);
    await streamOf(r.body.pid);
    await waitFor(() => !existsSync(pointFile(s.sid)), '无效的回退点在 result 后被删');
  });

  await check('S4 init 之前给出错误结果:删回退点,流里先发 cgui_rewind_cleared(detail = errors[0] 前 300 字)再发错误结果', async () => {
    const s = makeSession();
    writePoint(s.sid, { targetUuid: s.U3, forkAtUuid: s.A2, dropsTurnUuid: s.U3, leafUuid: s.A3 });
    nextScenario = 'error-before-init';
    const r = await send(s.sid);
    const pid = r.body?.pid || calls.length && [...chat.getActiveChatProcesses()].map((p) => p.pid).at(-1);
    assert.equal(calls.at(-1).options.resumeSessionAt, s.A2);
    const lines = await streamOf(pid);
    const iCleared = lines.findIndex((l) => l.type === 'cgui_rewind_cleared');
    const iResult = lines.findIndex((l) => l.type === 'result');
    assert.ok(iCleared >= 0 && iResult > iCleared, `顺序 ${iCleared} ${iResult}`);
    const c = lines[iCleared];
    assert.equal(c.sessionId, s.sid);
    assert.equal(c.detail, `No message found with message.uuid of: ${s.A2} ${LONG}`.slice(0, 300));
    assert.equal(existsSync(pointFile(s.sid)), false, '回退点在发这一行之前已删');
  });

  await check('S5 init 之前报错退出:删回退点,cgui_rewind_cleared(detail = 报错前 300 字)在错误行之前', async () => {
    const s = makeSession();
    writePoint(s.sid, { targetUuid: s.U3, forkAtUuid: s.A2, dropsTurnUuid: s.U3, leafUuid: s.A3 });
    nextScenario = 'throw-before-init';
    const r = await send(s.sid);
    const pid = r.body?.pid || chat.getActiveChatProcesses().map((p) => p.pid).at(-1);
    const lines = await streamOf(pid);
    const iCleared = lines.findIndex((l) => l.type === 'cgui_rewind_cleared');
    const iError = lines.findIndex((l) => l.type === 'error');
    assert.ok(iCleared >= 0 && iError > iCleared, `顺序 ${iCleared} ${iError}:${JSON.stringify(lines.map((l) => l.type))}`);
    assert.equal(lines[iCleared].detail, `Claude Code process exited with code 1 ${LONG}`.slice(0, 300));
    assert.equal(existsSync(pointFile(s.sid)), false);
  });

  await check('S5b 带回退点启动即退出(吐出任何事件之前):POST 500 CHAT_START_FAILED 另带 rewindCleared、回退点已删;不带回退点时不带该字段', async () => {
    const s = makeSession();
    writePoint(s.sid, { targetUuid: s.U3, forkAtUuid: s.A2, dropsTurnUuid: s.U3, leafUuid: s.A3 });
    nextScenario = 'throw-before-init';
    const r = await send(s.sid);
    assert.equal(r.status, 500);
    assert.equal(r.body?.code, 'CHAT_START_FAILED');
    assert.deepEqual(r.body?.rewindCleared, { sessionId: s.sid, detail: `Claude Code process exited with code 1 ${LONG}`.slice(0, 300) });
    assert.equal(existsSync(pointFile(s.sid)), false, '回退点已删');
    // 泵没报错就结束(什么事件都没有):同样 500、同样删回退点并带 rewindCleared,detail 为启动失败的原因
    const s2 = makeSession();
    writePoint(s2.sid, { targetUuid: s2.U3, forkAtUuid: s2.A2, dropsTurnUuid: s2.U3, leafUuid: s2.A3 });
    nextScenario = 'exit-before-init';
    const r2 = await send(s2.sid);
    assert.equal(r2.status, 500);
    assert.equal(r2.body?.code, 'CHAT_START_FAILED');
    assert.equal(calls.at(-1).options.resumeSessionAt, s2.A2, '这次确实带回退点启动');
    assert.equal(r2.body?.rewindCleared?.sessionId, s2.sid);
    assert.equal(r2.body.error, `会话进程启动失败：${r2.body.rewindCleared.detail}`);
    assert.equal(existsSync(pointFile(s2.sid)), false, '回退点已删');
    // 不带回退点:500 不带 rewindCleared
    const s3 = makeSession();
    nextScenario = 'throw-before-init';
    const r3 = await send(s3.sid);
    assert.equal(r3.status, 500);
    assert.equal(r3.body?.code, 'CHAT_START_FAILED');
    assert.equal(calls.at(-1).options.resumeSessionAt, undefined);
    assert.equal('rewindCleared' in (r3.body || {}), false);
  });

  await check('S6 init 之后给出错误结果(没写记录):不删、不发 cgui_rewind_cleared;result 后复查仍有效,留着', async () => {
    const s = makeSession();
    writePoint(s.sid, { targetUuid: s.U3, forkAtUuid: s.A2, dropsTurnUuid: s.U3, leafUuid: s.A3 });
    const pointText = readFileSync(pointFile(s.sid), 'utf8');
    nextScenario = 'error-after-init';
    const r = await send(s.sid);
    assert.equal(calls.at(-1).options.resumeSessionAt, s.A2);
    const lines = await streamOf(r.body.pid);
    assert.equal(lines.some((l) => l.type === 'cgui_rewind_cleared'), false);
    assert.ok(lines.some((l) => l.type === 'result' && l.is_error), '错误结果照常发出');
    await sleep(800); // 等 result 后那次复查做完
    assert.equal(readFileSync(pointFile(s.sid), 'utf8'), pointText, '仍有效的回退点不删、不改');
  });

  await check('S7 同一会话编号在两个项目目录各有一份,回退点记的是 readdir 排在后面的那份:发送前按那份判有效、带续接参数;result 后按那份复查,仍有效不删;projectHash 缺失 / 不合格 / 那份不在时退回 readdir 的第一份', async () => {
    const reader = await import('../../server/services/session-reader.js');
    const sid = randomUUID(); const ids = {};
    for (const n of [1, 2, 3]) { ids[`U${n}`] = randomUUID(); ids[`A${n}`] = randomUUID(); }
    const WORK2 = join(TMP, `work-dup-${sid.slice(0, 8)}`); mkdirSync(WORK2, { recursive: true });
    // r249a:后端首次判定信任之后才建的夹具工作区算未信任(发送回 403);先记成已信任(只写 CC-GUI 自己的记录)
    await (await import('./helpers/pretrust.mjs')).pretrustInProcess(WORK2);
    const root = join(HOME, '.claude', 'projects');
    const dirOf = (cwd) => cwd.replace(/[^A-Za-z0-9]/g, '-');
    mkdirSync(join(root, dirOf(WORK2)), { recursive: true });
    // readdir 排在前面的目录放只有两轮的旧份,后面的放三轮的新份(正在用的那份);记录里的 cwd 各自对得上所在目录
    const [firstCwd, laterCwd] = readdirSync(root).filter((d) => d === dirOf(WORK) || d === dirOf(WORK2)).map((d) => (d === dirOf(WORK) ? WORK : WORK2));
    const copy = (cwd, turns) => {
      let parent = null; let text = '';
      for (let n = 1; n <= turns; n++) {
        for (const [type, uuid, content] of [['user', ids[`U${n}`], `第${n}问`], ['assistant', ids[`A${n}`], `第${n}答`]]) {
          text += `${JSON.stringify({ ...JSON.parse(row(sid, type, uuid, parent, content)), cwd })}\n`;
          parent = uuid;
        }
      }
      const file = join(root, dirOf(cwd), `${sid}.jsonl`);
      writeFileSync(file, text);
      return file;
    };
    const firstFile = copy(firstCwd, 2); const laterFile = copy(laterCwd, 3);
    leafOf.set(sid, ids.A3);
    assert.equal(await reader.findSessionFile(sid), firstFile, '前提:不带 projectHash 时找到的是排在前面的旧份');
    const point = { v: 1, sessionId: sid, projectHash: dirOf(laterCwd), targetUuid: ids.U3, kind: 'turn', forkAtUuid: ids.A2, dropsTurnUuid: ids.U3, leafUuid: ids.A3, createdAt: Date.now() };
    mkdirSync(join(HOME, '.claude-gui', 'rewind-points'), { recursive: true });
    writeFileSync(pointFile(sid), JSON.stringify(point));
    const pointText = readFileSync(pointFile(sid), 'utf8');
    nextScenario = 'error-after-init';
    const r = await send(sid, { cwd: laterCwd });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(calls.at(-1).options.resumeSessionAt, ids.A2, '按那份判有效,带续接参数');
    await streamOf(r.body.pid);
    await sleep(800); // 等 result 后那次复查做完
    assert.equal(readFileSync(pointFile(sid), 'utf8'), pointText, '按那份复查仍有效,不删、不改');
    assert.equal(await reader.rewindPointSessionFile(sid), laterFile, '按回退点记的 projectHash 定位');
    for (const [projectHash, what] of [[undefined, '缺失'], [`../${dirOf(laterCwd)}`, '含路径分隔符'], ['..', '是 ..'], ['.', '是 .'], [`${dirOf(laterCwd)}.bak`, '含点'], ['-no-such-project-dir', '那份不在']]) {
      writeFileSync(pointFile(sid), JSON.stringify({ ...point, projectHash }));
      assert.equal(await reader.rewindPointSessionFile(sid), firstFile, `projectHash ${what}:退回 readdir 的第一份`);
    }
    writeFileSync(pointFile(sid), JSON.stringify({ ...point, v: 2 }));
    assert.equal(await reader.rewindPointSessionFile(sid), firstFile, '回退点文件级无效:退回 readdir 的第一份');
    rmSync(pointFile(sid));
  });

  await check('源码守卫:取回退点在复用块之前,有回退点时走关闭分支、不调复用;删之前核对文件没被换掉', () => {
    const src = readFileSync(new URL('../../server/routes/chat.js', import.meta.url), 'utf8');
    const iPoint = src.indexOf('const rewindPoint = sessionId && wellFormedRewindPoint(sessionId) ? await liveRewindPointForSend(sessionId) : null;');
    const iBranch = src.indexOf('if (sessionId && rewindPoint) {', iPoint);
    const iElse = src.indexOf('} else if (sessionId) {', iBranch);
    const iReuse = src.indexOf("if (await tryReuseIdleSlot() === 'handled') return;", iBranch);
    assert.ok(iPoint > 0 && iBranch > iPoint && iElse > iBranch && iReuse > iElse, `顺序 ${[iPoint, iBranch, iElse, iReuse]}`);
    assert.equal(src.slice(iBranch, iElse).includes('tryReuseIdleSlot'), false, '有回退点时不复用');
    assert.ok(src.includes("if (readFileSync(file, 'utf8') === before) await deleteRewindPoint(sessionId);"));
  });

  await check('源码守卫(页面):500 CHAT_START_FAILED 带 rewindCleared 与流里的 cgui_rewind_cleared 共用同一份处理,不抛成启动失败', () => {
    const app = readFileSync(new URL('../../client/src/App.jsx', import.meta.url), 'utf8');
    const DEF = 'const applyRewindCleared = async (clearedSessionId) => {';
    const iDef = app.indexOf(DEF);
    assert.ok(iDef > 0 && app.indexOf(DEF, iDef + 1) === -1, '处理函数只定义一处');
    const iDefEnd = app.indexOf('\n    };\n', iDef);
    const body = app.slice(iDef, iDefEnd);
    for (const piece of ['REWIND_CLEARED_NOTICE', "'cgui:composer-fill'", 'fetchMessagesForTab(', 'dropStashedUserBubble(sessionQueueKey, userMsgUuid)']) {
      assert.ok(body.includes(piece), `处理函数里有 ${piece}`);
    }
    // 黄字只在这一处给出:App.jsx 里 REWIND_CLEARED_NOTICE 除导入外都在处理函数里
    const lineStartOf = (i) => app.lastIndexOf('\n', i) + 1;
    const uses = [...app.matchAll(/REWIND_CLEARED_NOTICE/g)].map((m) => m.index).filter((i) => !app.startsWith('import ', lineStartOf(i)));
    assert.ok(uses.length >= 2 && uses.every((i) => i > iDef && i < iDefEnd), `黄字位置 ${uses} 应都在 [${iDef}, ${iDefEnd}] 内`);
    // 流里:收到 cgui_rewind_cleared 调它
    const iEv = app.indexOf("if (event.type === 'cgui_rewind_cleared') {");
    assert.ok(iEv > iDef && app.indexOf('await applyRewindCleared(event.sessionId);', iEv) - iEv < 120, '流里收到 cgui_rewind_cleared 调共用处理');
    // POST 应答:读应答之后、抛「发送失败」之前认 500 带 rewindCleared,调它后返回
    const POST500 = "if (res.status === 500 && respJson.code === 'CHAT_START_FAILED' && respJson.rewindCleared) { await applyRewindCleared(respJson.rewindCleared.sessionId); return; }";
    const iResp = app.indexOf('const respJson = await res.json();');
    const i500 = app.indexOf(POST500);
    const iThrow = app.indexOf('} else if (!res.ok || !respJson.pid) throw new Error(', iResp);
    assert.ok(iDef < iResp && iResp < i500 && i500 < iThrow, `顺序 ${[iDef, iResp, i500, iThrow]}`);
    assert.equal(app.split('applyRewindCleared(').length - 1, 3, '定义一处 + 两处调用');
  });
} finally {
  try { chat.closeAllPersistentProcesses(); } catch {}
  await new Promise((r) => server.close(r));
  rmSync(TMP, { recursive: true, force: true });
}
const failed = results.filter((x) => !x).length;
console.log(`\ncheck-r217-send: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
