#!/usr/bin/env node
// r222:会话分叉改用开发包 forkSession 的端到端单测(隔离家目录 + cu-preload;以方案实验 12 的矩阵为底)。锁住的行为:
//   ① 整份 / 轮中任一条锚点 / 压缩边界前后锚点:读历史与改动前的分叉逐条相同(去掉编号与时间),编号全新、forkedFrom 齐全;
//   ② 同编号副本在另一工作树:只读写 projectHash 指定的那一份;那一份 0 字节时 409、两边都不新增文件;
//   ③ 交错写入的另一分支 + 工作目录换算不上:截断按当前分支,不按文件顺序;
//   ④ 0 字节、只有记账行 → 409 SESSION_EMPTY;旧分支锚点 → 409;文件里没有的锚点 → 404;都不留文件;
//   ⑤ 开发包忽略 sessionStore → FORK_SDK_CONTRACT,任何目录都不新增文件;
//   ⑥ 子进程堆上限压低 → 内存不足退出,主进程存活、无临时文件;两路并发请求串行完成;
//   ⑦ 开发包版本与钉住的版本一致(升级时先重跑本单测各段 = 方案实验 9e、12,都过了再改钉住的版本)。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PINNED_SDK_VERSION = '0.3.358';
const SELF = fileURLToPath(import.meta.url);
const ROOT = join(dirname(SELF), '..', '..');

if (process.platform === 'win32') {
  console.log('check-r222-native-fork: skipped on win32 (POSIX 权限与软链夹具)');
  process.exit(0);
}
if (!process.env.CU_TEST_HOME) {
  // 外层:建隔离家目录,带 cu-preload 重跑自己(分叉子进程沿用 execArgv,预加载与家目录随之生效)。
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'cgui-r222-unit-')));
  const home = join(tmp, 'home');
  mkdirSync(home);
  const env = { ...process.env, HOME: home, USERPROFILE: home, CU_TEST_HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), CGUI_DISABLE_FILE_WATCHER: '1' };
  for (const k of Object.keys(env)) if (k.startsWith('ANTHROPIC_') || k.startsWith('CU_ALLOW_') || k === 'CLAUDE_CODE_OAUTH_TOKEN' || k === 'CGUI_ENABLE_LOCAL_ROUTES') delete env[k];
  const preload = pathToFileURL(join(dirname(SELF), 'q8-helpers', 'cu-preload.mjs')).href;
  const r = spawnSync(process.execPath, ['--import', preload, SELF], { env, stdio: 'inherit' });
  rmSync(tmp, { recursive: true, force: true });
  process.exit(r.status ?? 1);
}

const HOME = realpathSync(process.env.CU_TEST_HOME);
assert.equal(homedir(), process.env.CU_TEST_HOME, 'cu-preload 生效:homedir 指到隔离目录');
const TMP = dirname(HOME);
const PROJECTS = join(HOME, '.claude', 'projects');
mkdirSync(PROJECTS, { recursive: true });

// ⑦ 版本钉住
const sdkVersion = JSON.parse(readFileSync(join(ROOT, 'node_modules/@anthropic-ai/claude-agent-sdk/package.json'), 'utf8')).version;
assert.equal(sdkVersion, PINNED_SDK_VERSION, `开发包版本 ${sdkVersion} 与钉住的 ${PINNED_SDK_VERSION} 不同:先重跑本单测各段(方案实验 9e、12),都过了再改 PINNED_SDK_VERSION`);

const native = await import('../../server/services/fork-native.js');
const forkRoute = await import('../../server/routes/fork.js');
const reader = await import('../../server/services/session-reader.js');
const { resolveProjectDirName } = await import('../../server/utils/safe-path.js');
const sdk = await import('@anthropic-ai/claude-agent-sdk');
const { default: express } = await import('express');
assert.equal(forkRoute.isRealUserQuestion, native.isRealUserQuestion, 'fork.js 照旧导出 isRealUserQuestion(sessions.js 在用)');

// ── 夹具 ──
let clock = Date.parse('2026-12-01T00:00:00.000Z');
const ts = () => new Date((clock += 1000)).toISOString();
const text = (t) => [{ type: 'text', text: t }];
function ctx(sid, cwd) {
  const recs = [];
  const base = () => ({ isSidechain: false, userType: 'external', cwd, sessionId: sid, version: '2.1.331', gitBranch: '' });
  const push = (r) => { recs.push(r); return r; };
  return {
    recs,
    user: (p, content, extra = {}) => push({ parentUuid: p ?? null, ...base(), type: 'user', message: { role: 'user', content }, uuid: randomUUID(), timestamp: ts(), ...extra }),
    asst: (p, content) => push({ parentUuid: p ?? null, ...base(), message: { id: 'msg_' + randomUUID().slice(0, 8), type: 'message', role: 'assistant', model: 'claude-x', content }, type: 'assistant', uuid: randomUUID(), timestamp: ts() }),
    sys: (p, subtype, extra = {}) => push({ parentUuid: p ?? null, ...base(), type: 'system', subtype, content: subtype, level: 'info', uuid: randomUUID(), timestamp: ts(), ...extra }),
    att: (p, attachment) => push({ parentUuid: p ?? null, ...base(), type: 'attachment', attachment, uuid: randomUUID(), timestamp: ts() }),
    prog: (p) => push({ parentUuid: p ?? null, ...base(), type: 'progress', data: { type: 'hook_progress' }, uuid: randomUUID(), timestamp: ts() }),
    raw: (o) => push(o),
  };
}
const writeJsonl = (file, recs) => writeFileSync(file, recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
const readJsonl = (file) => readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
const listing = (dir) => readdirSync(dir).sort().map((n) => n + ':' + createHash('sha1').update(readFileSync(join(dir, n))).digest('hex'));
const allProjectFiles = () => readdirSync(PROJECTS, { recursive: true }).map(String).sort();
async function workspace(name) {
  const cwd = join(TMP, 'ws', name);
  mkdirSync(cwd, { recursive: true });
  const hash = (await resolveProjectDirName(cwd)).name;
  const pdir = join(PROJECTS, hash);
  mkdirSync(pdir, { recursive: true });
  return { cwd, hash, pdir };
}
function threeRounds(sid, cwd, tag) {
  const c = ctx(sid, cwd);
  c.raw({ type: 'custom-title', customTitle: '源名' + tag, sessionId: sid });
  const Q1 = c.user(null, tag + '第一问'); const A1 = c.asst(Q1.uuid, text(tag + '第一答'));
  const Q2 = c.user(A1.uuid, tag + '第二问'); const A2 = c.asst(Q2.uuid, text(tag + '第二答'));
  const Q3 = c.user(A2.uuid, tag + '第三问'); c.asst(Q3.uuid, text(tag + '第三答'));
  return c.recs;
}
// 方案实验 1/12 的 S1:多轮 + 工具 + progress + 附件 + 回退留下的旧分支 + 快照 / 标题 / 摘要行(不含侧链行:改动前的页面会把它错显成用户气泡)
function buildS1(sid, cwd) {
  const c = ctx(sid, cwd); const m = {};
  m.Q1 = c.user(null, 'Q1 第一问');
  c.raw({ type: 'file-history-snapshot', messageId: m.Q1.uuid, snapshot: { messageId: m.Q1.uuid, trackedFileBackups: {}, timestamp: ts() }, isSnapshotUpdate: false });
  m.A1 = c.asst(m.Q1.uuid, [{ type: 'text', text: 'A1 先跑工具' }, { type: 'tool_use', id: 'toolu_A1', name: 'Bash', input: { command: 'ls' } }]);
  m.P1 = c.prog(m.A1.uuid);
  m.R1 = c.user(m.P1.uuid, [{ type: 'tool_result', tool_use_id: 'toolu_A1', content: 'ok' }], { toolUseResult: { stdout: 'ok' }, sourceToolAssistantUUID: m.A1.uuid });
  m.A1b = c.asst(m.R1.uuid, text('A1 最终回复'));
  m.T1 = c.sys(m.A1b.uuid, 'turn_duration', { durationMs: 1000 });
  c.raw({ type: 'custom-title', customTitle: '源标题', sessionId: sid });
  c.raw({ type: 'ai-title', aiTitle: 'AI标题', sessionId: sid });
  m.Q2 = c.user(m.T1.uuid, 'Q2 第二问'); m.A2 = c.asst(m.Q2.uuid, text('A2 回复'));
  m.Q3old = c.user(m.A2.uuid, 'Q3 旧提问(回退前)'); m.A3old = c.asst(m.Q3old.uuid, text('A3 旧回复'));
  m.Q3 = c.user(m.A2.uuid, 'Q3 新提问(回退后)');
  m.A3 = c.asst(m.Q3.uuid, [{ type: 'text', text: 'A3 跑工具' }, { type: 'tool_use', id: 'toolu_A3', name: 'Read', input: { file_path: '/x' } }]);
  m.R3 = c.user(m.A3.uuid, [{ type: 'tool_result', tool_use_id: 'toolu_A3', content: 'done' }]);
  m.AT3 = c.att(m.R3.uuid, { type: 'todo_reminder', content: [], itemCount: 0 });
  m.A3b = c.asst(m.AT3.uuid, text('A3 最终回复'));
  m.Q4 = c.user(m.A3b.uuid, 'Q4 第四问'); m.A4 = c.asst(m.Q4.uuid, text('A4 回复'));
  c.raw({ type: 'summary', summary: '摘要行', leafUuid: m.A4.uuid });
  return { recs: c.recs, m };
}
// S2:两轮 → 压缩边界 → 压缩摘要 → 两轮
function buildS2(sid, cwd) {
  const c = ctx(sid, cwd); const m = {};
  m.Q1 = c.user(null, 'C-Q1 压缩前第一问');
  m.A1 = c.asst(m.Q1.uuid, [{ type: 'text', text: 'C-A1 跑工具' }, { type: 'tool_use', id: 'toolu_C1', name: 'Bash', input: { command: 'pwd' } }]);
  m.R1 = c.user(m.A1.uuid, [{ type: 'tool_result', tool_use_id: 'toolu_C1', content: '/x' }]);
  m.A1b = c.asst(m.R1.uuid, text('C-A1 最终回复'));
  m.Q2 = c.user(m.A1b.uuid, 'C-Q2 压缩前第二问'); m.A2 = c.asst(m.Q2.uuid, text('C-A2 回复'));
  m.B = c.sys(null, 'compact_boundary', { logicalParentUuid: m.A2.uuid, compactMetadata: { trigger: 'manual', preTokens: 5000 } });
  m.SUM = c.user(m.B.uuid, 'This session is being continued from a previous conversation. 摘要正文', { isCompactSummary: true, isVisibleInTranscriptOnly: true });
  m.Q3 = c.user(m.SUM.uuid, 'C-Q3 压缩后第一问'); m.A3 = c.asst(m.Q3.uuid, text('C-A3 回复'));
  m.Q4 = c.user(m.A3.uuid, 'C-Q4 压缩后第二问'); m.A4 = c.asst(m.Q4.uuid, text('C-A4 回复'));
  return { recs: c.recs, m };
}
// 改动前的分叉(逐行复制、只换顶层 sessionId;有锚点时按文件顺序复制到下一条真提问之前)作对照
function legacyFork(src, dest, oldId, newId, anchor) {
  const out = []; let matched = !anchor;
  for (const line of readFileSync(src, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const obj = JSON.parse(line);
    if (anchor && matched && native.isRealUserQuestion(obj)) break;
    if (obj.sessionId === oldId) obj.sessionId = newId;
    out.push(JSON.stringify(obj));
    if (anchor && !matched && obj.uuid === anchor) matched = true;
  }
  writeFileSync(dest, out.join('\n') + '\n');
  return matched;
}
// r365: session-reader 读历史对带 forkedFrom 的继承消息附 inherited / forkedFromUuid，以及按新 uuid 聚合 coveredUuids
const DROP = /^(uuid|parentUuid|logicalParentUuid|sessionId|timestamp|forkedFrom|forkedFromUuid|inherited|coveredUuids|sourceToolAssistantUUID|leafUuid|promptId)$/;
// 版式 C(0.2.479)起读历史会用时间戳差给没有 turn_duration 记录的回合推算 durationMs;分叉按 r222 设计把最后一条消息的
// 时间记为分叉时刻,该回合由此派生的耗时与旧式复制不同(其余字段必须逐条相同),所以比较时豁免回合上的 durationMs。
// 记录里的 turn_duration 是否照常读出由 sameAsLegacy 里 S1 whole 的专项断言钉住(不靠时间差,分叉文件里两样都在)。
const strip = (v) => (Array.isArray(v) ? v.map(strip) : (v && typeof v === 'object')
  ? Object.fromEntries(Object.entries(v).filter(([k]) => !DROP.test(k) && !(k === 'durationMs' && v.type === 'turn')).map(([k, x]) => [k, strip(x)])) : v);
const history = async (sid, hash) => strip((await reader.getSessionMessages(sid, hash, {})).messages || []);

const sentinelDir = await native.forkSentinelDir();
async function forkInProcess(ws, sid, anchor) {
  const tmpPath = join(ws.pdir, `.${randomUUID()}${native.FORK_TMP_SUFFIX}`);
  const r = await native.forkCore({ srcFile: join(ws.pdir, sid + '.jsonl'), sessionId: sid, upToUuid: anchor, title: 't', sentinelDir, tmpPath });
  renameSync(tmpPath, join(ws.pdir, r.newId + '.jsonl'));
  return r.newId;
}
async function sameAsLegacy(ws, sid, label, anchor) {
  const file = join(ws.pdir, sid + '.jsonl');
  const srcBytes = readFileSync(file);
  const srcUuids = new Set(readJsonl(file).map((r) => r.uuid).filter(Boolean));
  const newId = await forkInProcess(ws, sid, anchor);
  const oldId = randomUUID();
  assert.ok(legacyFork(file, join(ws.pdir, oldId + '.jsonl'), sid, oldId, anchor), `${label}: 对照分叉找到锚点`);
  const got = await history(newId, ws.hash);
  assert.ok(got.length > 0, `${label}: 历史非空`);
  assert.deepEqual(got, await history(oldId, ws.hash), `${label}: 读历史与改动前分叉逐条相同(耗时字段除外,见 strip)`);
  if (label === 'S1 whole') {
    // 分叉保留 system/turn_duration 记录:第一轮(turn_duration 1000 毫秒)读出的耗时仍来自记录本身,不是时间差兜底。
    const rawNew = (await reader.getSessionMessages(newId, ws.hash, {})).messages || [];
    const firstTurn = rawNew.find((m) => m.type === 'turn');
    assert.equal(firstTurn?.durationMs, 1000, 'S1 whole: 记录里的 turn_duration(1000 毫秒)分叉后照常读出');
    const newRecs = readJsonl(join(ws.pdir, newId + '.jsonl'));
    assert.ok(newRecs.some((r) => r.type === 'system' && r.subtype === 'turn_duration' && Number(r.durationMs) === 1000),
      'S1 whole: 分叉文件保留 turn_duration 记录');
  }
  for (const r of readJsonl(join(ws.pdir, newId + '.jsonl'))) {
    if (r.uuid) assert.ok(!srcUuids.has(r.uuid), `${label}: 编号全新`);
    if (r.type === 'user' || r.type === 'assistant') {
      assert.equal(r.forkedFrom?.sessionId, sid, `${label}: forkedFrom.sessionId`);
      assert.ok(srcUuids.has(r.forkedFrom?.messageUuid), `${label}: forkedFrom.messageUuid 是源编号`);
    }
  }
  assert.ok(srcBytes.equals(readFileSync(file)), `${label}: 源文件不变`);
}

const app = express();
app.use(express.json());
app.use('/api', forkRoute.default);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const post = async (body) => {
  const r = await fetch(`http://127.0.0.1:${server.address().port}/api/fork`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};

try {
  // ① 矩阵
  const wsM = await workspace('projS');
  const S1 = randomUUID(); const s1 = buildS1(S1, wsM.cwd);
  writeJsonl(join(wsM.pdir, S1 + '.jsonl'), s1.recs);
  await sameAsLegacy(wsM, S1, 'S1 whole', null);
  for (const k of ['Q1', 'A1', 'R1', 'A1b', 'T1', 'Q2', 'A2', 'Q3', 'A3', 'R3', 'AT3', 'A3b', 'Q4', 'A4', 'P1']) await sameAsLegacy(wsM, S1, 'S1 ' + k, s1.m[k].uuid);
  for (const k of ['Q3old', 'A3old']) {
    await assert.rejects(forkInProcess(wsM, S1, s1.m[k].uuid), (e) => e.forkCode === 'FORK_ANCHOR_OFF_BRANCH', `S1 ${k}: 旧分支锚点`);
  }
  const S2 = randomUUID(); const s2 = buildS2(S2, wsM.cwd);
  writeJsonl(join(wsM.pdir, S2 + '.jsonl'), s2.recs);
  await sameAsLegacy(wsM, S2, 'S2 whole', null);
  for (const k of ['Q1', 'A1', 'A1b', 'Q2', 'A2', 'B', 'SUM', 'Q3', 'A3', 'Q4', 'A4']) await sameAsLegacy(wsM, S2, 'S2 ' + k, s2.m[k].uuid);
  assert.equal(readdirSync(wsM.pdir).filter((n) => n.endsWith(native.FORK_TMP_SUFFIX)).length, 0, '矩阵:无临时文件');

  // ② 同编号副本在另一工作树
  const repo = join(TMP, 'ws', 'repo'); const wt = join(TMP, 'ws', 'repo-wt');
  mkdirSync(repo, { recursive: true });
  const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(HOME, 'no-gitconfig') };
  for (const args of [['init', '-q'], ['commit', '-q', '--allow-empty', '-m', 'init'], ['worktree', 'add', '-q', wt]]) {
    const g = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, env: gitEnv, encoding: 'utf8' });
    assert.equal(g.status, 0, `git ${args[0]}: ${g.stderr}`);
  }
  const A = { hash: (await resolveProjectDirName(repo)).name }; const B = { hash: (await resolveProjectDirName(wt)).name };
  A.pdir = join(PROJECTS, A.hash); B.pdir = join(PROJECTS, B.hash);
  mkdirSync(A.pdir, { recursive: true }); mkdirSync(B.pdir, { recursive: true });
  const X = randomUUID();
  writeJsonl(join(A.pdir, X + '.jsonl'), threeRounds(X, repo, '甲'));
  writeJsonl(join(B.pdir, X + '.jsonl'), threeRounds(X, wt, '乙'));
  const bBefore = listing(B.pdir); const aBefore = new Set(readdirSync(A.pdir));
  const fa = await post({ sessionId: X, projectHash: A.hash });
  assert.equal(fa.status, 200, JSON.stringify(fa.body));
  assert.deepEqual(readdirSync(A.pdir).filter((n) => !aBefore.has(n)), [fa.body.newSessionId + '.jsonl'], '新文件只在 A');
  assert.deepEqual(listing(B.pdir), bBefore, 'B 目录与文件不变');
  const hist = JSON.stringify(await history(fa.body.newSessionId, A.hash));
  assert.ok(hist.includes('甲第一问') && !hist.includes('乙'), '读的是 A 那份');
  writeFileSync(join(A.pdir, X + '.jsonl'), '');
  const aList = listing(A.pdir);
  const fe = await post({ sessionId: X, projectHash: A.hash });
  assert.deepEqual([fe.status, fe.body], [409, { ok: false, code: 'SESSION_EMPTY', error: '会话里还没有可分叉的消息' }]);
  assert.deepEqual([listing(A.pdir), listing(B.pdir)], [aList, bBefore], 'A 那份为空:两边都不新增文件');

  // ③ 交错写入的另一分支 + 工作目录换算不上(cwd 与会话目录名对不上):按当前分支截到 A3b,不按文件顺序截到 Q3
  const wsC = await workspace('projC');
  const C = randomUUID(); const c = ctx(C, join(TMP, 'elsewhere', 'not-this-dir'));
  const cQ1 = c.user(null, 'Q1'); const cA1 = c.asst(cQ1.uuid, text('A1'));
  const cQ2 = c.user(cA1.uuid, 'Q2'); const cA2 = c.asst(cQ2.uuid, text('A2'));
  const cQ3 = c.user(cA2.uuid, 'Q3'); c.user(cA2.uuid, 'Q3x 另一进程写入的提问');
  const cA3 = c.asst(cQ3.uuid, text('A3')); const cA3b = c.asst(cA3.uuid, text('A3b'));
  const cQ4 = c.user(cA3b.uuid, 'Q4'); c.asst(cQ4.uuid, text('A4'));
  writeJsonl(join(wsC.pdir, C + '.jsonl'), c.recs);
  const cNew = readJsonl(join(wsC.pdir, (await forkInProcess(wsC, C, cQ3.uuid)) + '.jsonl'));
  const byId = new Map(cNew.filter((r) => r.uuid).map((r) => [r.uuid, r]));
  const chain = [];
  for (let r = [...cNew].reverse().find((x) => x.type === 'user' || x.type === 'assistant'); r; r = byId.get(r.parentUuid)) chain.unshift(r.forkedFrom?.messageUuid);
  assert.deepEqual(chain, [cQ1, cA1, cQ2, cA2, cQ3, cA3, cA3b].map((r) => r.uuid), '新会话当前分支 = Q1…A3b');

  // ④ 空会话、只有记账行、旧分支锚点、不存在的锚点(经路由)
  const wsE = await workspace('projE');
  const E0 = randomUUID(); writeFileSync(join(wsE.pdir, E0 + '.jsonl'), '');
  const E1 = randomUUID();
  writeJsonl(join(wsE.pdir, E1 + '.jsonl'), [
    { type: 'custom-title', customTitle: '记账', sessionId: E1 },
    { type: 'queue-operation', operation: 'enqueue', timestamp: ts(), sessionId: E1, content: '排队' },
    { type: 'queue-operation', operation: 'dequeue', timestamp: ts(), sessionId: E1 },
  ]);
  const S1e = randomUUID(); writeJsonl(join(wsE.pdir, S1e + '.jsonl'), buildS1(S1e, wsE.cwd).recs);
  const eBefore = listing(wsE.pdir);
  for (const sid of [E0, E1]) {
    const r = await post({ sessionId: sid, projectHash: wsE.hash });
    assert.deepEqual([r.status, r.body], [409, { ok: false, code: 'SESSION_EMPTY', error: '会话里还没有可分叉的消息' }], 'SESSION_EMPTY');
  }
  const s1e = readJsonl(join(wsE.pdir, S1e + '.jsonl'));
  const oldAnchor = s1e.find((r) => r.message?.content === 'Q3 旧提问(回退前)').uuid;
  const off = await post({ sessionId: S1e, projectHash: wsE.hash, upToUuid: oldAnchor });
  assert.deepEqual([off.status, off.body], [409, { ok: false, code: 'FORK_ANCHOR_OFF_BRANCH', error: '这条消息已被回退或改写，请刷新会话后重试' }]);
  const absent = await post({ sessionId: S1e, projectHash: wsE.hash, upToUuid: randomUUID() });
  assert.deepEqual([absent.status, absent.body], [404, { error: 'upToUuid not found in session' }]);
  assert.deepEqual(listing(wsE.pdir), eBefore, '以上都不留文件');
  const titled = await post({ sessionId: S1e, projectHash: wsE.hash, title: '  新名\n第二行 ' });
  assert.equal(titled.status, 200, JSON.stringify(titled.body));
  const tFile = join(wsE.pdir, titled.body.newSessionId + '.jsonl');
  assert.equal(statSync(tFile).mode & 0o777, 0o600, '新文件 0600');
  assert.equal(readJsonl(tFile).filter((r) => r.type === 'custom-title').at(-1).customTitle, '新名\n第二行', '标题去首尾空白、换行原样');

  // ⑤ 开发包忽略 sessionStore → 契约错误,任何目录都不新增文件
  const ignoring = {
    ...sdk,
    forkSession: (id, o) => sdk.forkSession(id, { ...o, sessionStore: undefined }),
    getSessionMessages: (id, o) => sdk.getSessionMessages(id, { ...o, sessionStore: undefined }),
  };
  const filesBefore = allProjectFiles();
  for (const anchor of [null, s1.m.Q2.uuid]) {
    const tmpPath = join(wsM.pdir, `.${randomUUID()}${native.FORK_TMP_SUFFIX}`);
    await assert.rejects(native.forkCore({ srcFile: join(wsM.pdir, S1 + '.jsonl'), sessionId: S1, upToUuid: anchor, title: 't', sentinelDir, tmpPath }, { sdk: ignoring }),
      (e) => e.forkCode === 'FORK_SDK_CONTRACT', `接口被忽略(锚点 ${anchor}):契约错误`);
    assert.equal(existsSync(tmpPath), false, '没有临时文件');
  }
  assert.deepEqual(allProjectFiles(), filesBefore, '接口被忽略:任何项目目录都不新增文件');

  // ⑥ 子进程内存不足:约 80MB 的会话、堆上限 64MB → FORK_CHILD_EXIT + oom,主进程存活、无临时文件
  const wsB = await workspace('projBig');
  const G = randomUUID(); const g = ctx(G, wsB.cwd); const big = 'x'.repeat(2 * 1024 * 1024);
  let parent = null;
  for (let i = 0; i < 40; i++) { const q = g.user(parent, 'Q' + i); parent = g.asst(q.uuid, text(big)).uuid; }
  writeJsonl(join(wsB.pdir, G + '.jsonl'), g.recs);
  const bigBefore = listing(wsB.pdir);
  const oom = await native.runFork({ projectDir: wsB.pdir, srcFile: join(wsB.pdir, G + '.jsonl'), sessionId: G, title: 't' }, { maxOldSpaceMb: 64 });
  assert.equal(oom.ok, false); assert.equal(oom.code, 'FORK_CHILD_EXIT'); assert.equal(oom.oom, true, 'oom 标记');
  assert.deepEqual(listing(wsB.pdir), bigBefore, '内存不足:无临时文件、无新文件');

  // 两路并发请求:都成功、编号不同、无临时文件;队列按先后串行
  const wsP = await workspace('projP');
  const P = randomUUID(); writeJsonl(join(wsP.pdir, P + '.jsonl'), threeRounds(P, wsP.cwd, '并'));
  const [p1, p2] = await Promise.all([post({ sessionId: P, projectHash: wsP.hash }), post({ sessionId: P, projectHash: wsP.hash })]);
  assert.deepEqual([p1.status, p2.status], [200, 200], '主进程存活,两路都成功');
  assert.notEqual(p1.body.newSessionId, p2.body.newSessionId);
  for (const p of [p1, p2]) assert.ok(existsSync(join(wsP.pdir, p.body.newSessionId + '.jsonl')));
  assert.equal(readdirSync(wsP.pdir).filter((n) => n.endsWith(native.FORK_TMP_SUFFIX)).length, 0, '无临时文件');
  const order = [];
  const job = (name, ms) => () => new Promise((res) => { order.push(name + '+'); setTimeout(() => { order.push(name + '-'); res(); }, ms); });
  await Promise.all([native.serial(job('a', 40)), native.serial(() => { throw new Error('boom'); }).catch(() => {}), native.serial(job('b', 1))]);
  assert.deepEqual(order, ['a+', 'a-', 'b+', 'b-'], '同一时间只跑一个,出错的不挡后面的');

  // 临时文件名判定
  assert.equal(native.isForkTmpName(`.${randomUUID()}.jsonl.forking`), true);
  for (const n of ['.r222-not-uuid.jsonl.forking', `${randomUUID()}.jsonl.forking`, `.${randomUUID()}.jsonl`, 'notes.txt']) assert.equal(native.isForkTmpName(n), false, n);
} finally {
  server.close();
}
console.log('check-r222-native-fork: all assertions passed');
process.exit(0);
