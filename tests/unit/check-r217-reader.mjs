// check-r217-reader:读历史接上当前分支筛选(r217 S5;接口 3.0.3、3.5、3.0.6)。
// node tests/unit/check-r217-reader.mjs
// 在临时家目录里(HOME / CLAUDE_CONFIG_DIR 指向 mkdtemp 目录,不读真实 ~/.claude、~/.claude-gui)写合成会话,
// 经 server/services/session-reader.js 的 getSessionMessages 读取;当前分支由真实开发包 getSessionMessages 决定。
// 普通会话应答与改动前逐字节相同由验收 A1(基准文件取自改动前的代码)证明,这里验带分支、回退点与统计口径。
// 另:主仓 .devflow/r217-native-spike/out 里有真实命令行写的 *-after 取样时(或 R217_SPIKE_OUT 指定),逐个核对
// 「显示的消息里没有开发包不返回的记录」;找不到时打印 SKIP。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r217-reader-')));
process.env.HOME = home; process.env.USERPROFILE = home; process.env.CLAUDE_CONFIG_DIR = path.join(home, '.claude');
for (const k of Object.keys(process.env)) if (k.startsWith('ANTHROPIC_')) delete process.env[k];
const reader = await import('../../server/services/session-reader.js');
const br = await import('../../server/utils/session-branch.js');

const results = [];
async function check(name, fn) {
  try { await fn(); results.push(true); console.log(`  ok  ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 4).join('\n       ')}`); }
}
const rid = () => crypto.randomUUID();
let clock = Date.parse('2026-11-29T00:00:00.000Z');
const ts = () => new Date((clock += 1000)).toISOString();
const WS = path.join(home, 'ws');
fs.mkdirSync(WS, { recursive: true });
const HASH = WS.replace(/[^a-zA-Z0-9]/g, '-');
const PROJ = path.join(home, '.claude', 'projects', HASH);
fs.mkdirSync(PROJ, { recursive: true });
const POINTS = path.join(home, '.claude-gui', 'rewind-points');

function builders(sid) {
  const base = { isSidechain: false, userType: 'external', entrypoint: 'cli', cwd: WS, sessionId: sid, version: '2.1.331', gitBranch: '' };
  return {
    user: (uuid, parent, text) => ({ ...base, parentUuid: parent, promptId: rid(), type: 'user', message: { role: 'user', content: text }, uuid, timestamp: ts() }),
    asst: (uuid, parent, text) => ({ ...base, parentUuid: parent, type: 'assistant', uuid, timestamp: ts(), message: { id: `msg_${uuid}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text }], usage: { input_tokens: 10, output_tokens: 1 } } }),
  };
}
const writeSession = (sid, recs) => fs.writeFileSync(path.join(PROJ, `${sid}.jsonl`), `${recs.map((r) => JSON.stringify(r)).join('\n')}\n`);
const read = (sid) => reader.getSessionMessages(sid, HASH);
const shownUuids = (out) => out.messages.map((m) => m.uuid);
const writePoint = (point) => { fs.mkdirSync(POINTS, { recursive: true }); fs.writeFileSync(path.join(POINTS, `${point.sessionId}.json`), JSON.stringify(point)); };

// 回退后又发过一条:N3 与回复留在文件里成废弃分支,新提问接在 a2 之后
function branched() {
  const sid = rid(); const b = builders(sid); const [u1, a1, u2, a2, u3, a3, u4, a4] = Array.from({ length: 8 }, rid);
  const recs = [b.user(u1, null, '问1'), b.asst(a1, u1, '答1'), b.user(u2, a1, '问2'), b.asst(a2, u2, '答2'),
    b.user(u3, a2, '被回退的问3'), b.asst(a3, u3, '被回退的答3'), b.user(u4, a2, '回退后的新问'), b.asst(a4, u4, '新答')];
  writeSession(sid, recs);
  return { sid, recs, ids: { u1, a1, u2, a2, u3, a3, u4, a4 } };
}

console.log('[接口 3.0.3 / 3.5:读历史只显示当前分支]');
await check('带废弃分支:显示的消息不含废弃的问答,顺序不变;usageTotals 与 historyStats 仍按整份文件(含废弃分支的调用)', async () => {
  const { sid, ids } = branched();
  const out = await read(sid);
  assert.deepEqual(shownUuids(out), [ids.u1, ids.a1, ids.u2, ids.a2, ids.u4, ids.a4]);
  assert.equal(out.total, 6);
  assert.equal(out.usageTotals.apiCalls, 4, '四次接口调用都算(含废弃分支那一次)');
  assert.equal(out.usageTotals.input, 40);
  assert.equal(out.historyStats.usageByModel[0].apiCalls, 4, 'historyStats 的费用按整份文件');
  assert.equal(out.historyStats.total, 8, 'historyStats 按整份文件组装的消息条数');
  const paged = await reader.getSessionMessages(sid, HASH, { limit: 2 });
  assert.deepEqual(paged.messages.map((m) => m.uuid), [ids.u4, ids.a4], '分页在筛选后的消息上切');
  assert.equal(paged.total, 6);
});
await check('没有分支的会话:不去任何记录,统计与显示同一份(historyStats.total === total)', async () => {
  const sid = rid(); const b = builders(sid); const [u1, a1, u2, a2] = Array.from({ length: 4 }, rid);
  writeSession(sid, [b.user(u1, null, '问1'), b.asst(a1, u1, '答1'), { type: 'last-prompt', lastPrompt: '问2', sessionId: sid }, b.user(u2, a1, '问2'), b.asst(a2, u2, '答2')]);
  const out = await read(sid);
  assert.deepEqual(shownUuids(out), [u1, a1, u2, a2]);
  assert.equal(out.historyStats.total, out.total);
  assert.equal(out.usageTotals.apiCalls, 2);
});

console.log('[接口 3.0.6:待生效回退点]');
await check('有效回退点:回退点之后的记录(不论是否在当前分支上)都不显示;读历史不删回退点文件', async () => {
  const sid = rid(); const b = builders(sid); const [u1, a1, u2, a2, u3, a3] = Array.from({ length: 6 }, rid);
  writeSession(sid, [b.user(u1, null, '问1'), b.asst(a1, u1, '答1'), b.user(u2, a1, '问2'), b.asst(a2, u2, '答2'), b.user(u3, a2, '问3'), b.asst(a3, u3, '答3')]);
  writePoint({ v: 1, sessionId: sid, projectHash: HASH, targetUuid: u3, kind: 'turn', forkAtUuid: a2, dropsTurnUuid: u3, leafUuid: a3, createdAt: Date.now() });
  const out = await read(sid);
  assert.deepEqual(shownUuids(out), [u1, a1, u2, a2]);
  assert.equal(out.usageTotals.apiCalls, 3, '用量仍按整份文件');
  assert.ok(fs.existsSync(path.join(POINTS, `${sid}.json`)));
});
await check('无效回退点(末端对不上 / 格式不合格 / 回退点编号不在文件里)一律忽略、不删文件,显示与没有回退点时相同', async () => {
  const sid = rid(); const b = builders(sid); const [u1, a1, u2, a2] = Array.from({ length: 4 }, rid);
  writeSession(sid, [b.user(u1, null, '问1'), b.asst(a1, u1, '答1'), b.user(u2, a1, '问2'), b.asst(a2, u2, '答2')]);
  const good = { v: 1, sessionId: sid, projectHash: HASH, targetUuid: u2, kind: 'turn', forkAtUuid: a1, dropsTurnUuid: u2, leafUuid: a2, createdAt: Date.now() };
  for (const bad of [{ ...good, leafUuid: rid() }, { ...good, v: 2 }, { ...good, forkAtUuid: rid() }, { ...good, sessionId: rid() }, { ...good, dropsTurnUuid: 'bad id!' }]) {
    fs.mkdirSync(POINTS, { recursive: true });
    fs.writeFileSync(path.join(POINTS, `${sid}.json`), JSON.stringify(bad)); // 文件名总是本会话;sessionId 不一致那条按文件级无效
    const out = await read(sid);
    assert.deepEqual(shownUuids(out), [u1, a1, u2, a2], `无效回退点 ${JSON.stringify(bad).slice(0, 80)} 不应生效`);
    assert.ok(fs.existsSync(path.join(POINTS, `${sid}.json`)), '读历史不删回退点');
  }
  fs.writeFileSync(path.join(POINTS, `${sid}.json`), '{ 坏的 json');
  assert.deepEqual(shownUuids(await read(sid)), [u1, a1, u2, a2], '解析不了的回退点文件按无效');
});
await check('liveRewindPointOf:有效时返回回退点,无效或没有文件时 null', async () => {
  const sid = rid(); const b = builders(sid); const [u1, a1, u2, a2] = Array.from({ length: 4 }, rid);
  writeSession(sid, [b.user(u1, null, '问1'), b.asst(a1, u1, '答1'), b.user(u2, a1, '问2'), b.asst(a2, u2, '答2')]);
  const file = path.join(PROJ, `${sid}.jsonl`);
  assert.equal(await reader.liveRewindPointOf(sid, file), null);
  const point = { v: 1, sessionId: sid, projectHash: HASH, targetUuid: u2, kind: 'turn', forkAtUuid: a1, dropsTurnUuid: u2, leafUuid: a2, createdAt: Date.now() };
  writePoint(point);
  assert.deepEqual(await reader.liveRewindPointOf(sid, file), point);
  writePoint({ ...point, leafUuid: rid() });
  assert.equal(await reader.liveRewindPointOf(sid, file), null);
  assert.equal(await reader.liveRewindPointOf('../x', file), null, '会话编号不合格不拼路径');
});
await check('目录名与开发包按工作目录换算的不一致:按 dir 读到 0 条后不给 dir 再读,照常筛', async () => {
  const { recs, ids } = branched();
  const odd = path.join(home, '.claude', 'projects', 'odd-hash');
  fs.mkdirSync(odd, { recursive: true });
  const sid2 = rid();
  const moved = recs.map((r) => ({ ...r, sessionId: sid2 }));
  fs.writeFileSync(path.join(odd, `${sid2}.jsonl`), `${moved.map((r) => JSON.stringify(r)).join('\n')}\n`);
  const out = await reader.getSessionMessages(sid2, 'odd-hash');
  assert.deepEqual(shownUuids(out), [ids.u1, ids.a1, ids.u2, ids.a2, ids.u4, ids.a4]);
});

console.log('[真实命令行取样(*-after:回退后又发过消息)]');
const spikeOut = process.env.R217_SPIKE_OUT || path.resolve(ROOT, '..', '..', '..', '.devflow', 'r217-native-spike', 'out');
const spikeFiles = fs.existsSync(spikeOut) ? fs.readdirSync(spikeOut).filter((f) => /-after\.transcript\.jsonl$/.test(f)) : [];
if (!spikeFiles.length) console.log(`  SKIP 找不到取样目录或没有 *-after 取样(${spikeOut})`);
for (const f of spikeFiles) {
  const mustHide = /^(N1|N3|F2|I1|C1|TB1)-after\./.test(f); // 方案 S1 ② 列的带分支取样;其余 *-after(被拒、普通续接)没有分支
  await check(`${f}:显示的消息里没有开发包不返回的对话记录${mustHide ? ',且确有记录被去掉' : ''}`, async () => {
    const text = fs.readFileSync(path.join(spikeOut, f), 'utf8');
    const recs = text.split('\n').filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } });
    const oldSid = recs.find((r) => r && typeof r.sessionId === 'string')?.sessionId;
    const sid = rid();
    const rewritten = recs.filter(Boolean).map((r) => ({ ...r, ...(r.sessionId === oldSid ? { sessionId: sid } : {}), ...(typeof r.cwd === 'string' ? { cwd: WS } : {}) }));
    writeSession(sid, rewritten);
    const sdkMessages = await reader.readCurrentBranch(sid, rewritten);
    assert.ok(Array.isArray(sdkMessages) && sdkMessages.length, '开发包应读得到');
    const { hiddenUuids } = br.branchFilter(rewritten, { sdkMessages });
    if (mustHide) assert.ok(hiddenUuids.size > 0, '回退后又发过消息的会话应有被去掉的记录');
    const out = await read(sid);
    for (const m of out.messages) assert.ok(!hiddenUuids.has(m.uuid), `显示了不在当前分支上的 ${m.type} ${m.uuid}`);
  });
}

console.log('[读当前分支给不给 dir:对不上会话文件所在目录就不给,不触发开发包的 git 查询]');
await check('sdkReadDirFor:目录名对得上才给(原始路径或 realpath 后;macOS / Windows 不分大小写);对不上、换算超过 200 字符不给;不给文件路径时同改动前', async () => {
  const sid = rid(); const b = builders(sid);
  const recs = [b.user(rid(), null, '问')];
  const file = path.join(PROJ, `${sid}.jsonl`);
  assert.equal(reader.sdkReadDirFor(recs, file), WS, '对得上应给');
  assert.equal(reader.sdkReadDirFor(recs, path.join(home, '.claude', 'projects', '-other-dir', `${sid}.jsonl`)), undefined, '对不上不给');
  assert.equal(reader.sdkReadDirFor(recs), WS, '不给文件路径同改动前');
  assert.equal(reader.sdkReadDirFor(recs, null), WS); assert.equal(reader.sdkReadDirFor([], file), undefined, '记录里没有 cwd 时不给');
  const upper = path.join(home, '.claude', 'projects', HASH.toUpperCase(), `${sid}.jsonl`);
  for (const [platform, want] of [['darwin', WS], ['win32', WS], ['linux', undefined]]) assert.equal(reader.sdkReadDirFor(recs, upper, platform), want, `大小写(${platform})`);
  const link = path.join(home, 'ws-link'); fs.symlinkSync(WS, link);
  assert.equal(reader.sdkReadDirFor([{ ...recs[0], cwd: link }], file), link, '软链接 realpath 后对得上应给,给的仍是记录里的原始 cwd');
  const longCwd = path.join(home, 'L'.repeat(240));
  const longFile = path.join(home, '.claude', 'projects', longCwd.replace(/[^A-Za-z0-9]/g, '-'), `${sid}.jsonl`);
  assert.equal(reader.sdkReadDirFor([{ ...recs[0], cwd: longCwd }], longFile), undefined, '换算超过 200 字符按对不上');
});
await check('readCurrentBranch 带会话文件路径:对得上按 dir 读、对不上直接不给 dir 读,都读出这个会话的当前分支;不给文件路径时与改动前相同', async () => {
  const { sid, recs } = branched();
  const file = path.join(PROJ, `${sid}.jsonl`);
  const uuids = (msgs) => msgs.map((m) => m.uuid);
  const base = await reader.readCurrentBranch(sid, recs);
  assert.ok(Array.isArray(base) && base.length > 0, '不给文件路径应读出当前分支');
  assert.deepEqual(uuids(await reader.readCurrentBranch(sid, recs, file)), uuids(base));
  const moved = recs.map((r) => ({ ...r, cwd: path.join(home, 'elsewhere') }));
  assert.equal(reader.sdkReadDirFor(moved, file), undefined);
  assert.deepEqual(uuids(await reader.readCurrentBranch(sid, moved, file)), uuids(base), '不给 dir 时按会话编号找到同一份');
});

fs.rmSync(home, { recursive: true, force: true });
const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
