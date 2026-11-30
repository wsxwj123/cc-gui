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
    assert.equal(br.sdkBranchForeignTo(rewritten, sdkMessages), false, '真实命令行写的会话,读到它自己的当前分支不应判成不属于');
    const { hiddenUuids } = br.branchFilter(rewritten, { sdkMessages });
    if (mustHide) assert.ok(hiddenUuids.size > 0, '回退后又发过消息的会话应有被去掉的记录');
    const out = await read(sid);
    for (const m of out.messages) assert.ok(!hiddenUuids.has(m.uuid), `显示了不在当前分支上的 ${m.type} ${m.uuid}`);
  });
}

console.log('[读当前分支给不给 dir:按开发包的规则(真实路径,macOS 上再 NFC 归一)换算,对不上会话文件所在目录就不给,不触发开发包的 git 查询]');
const projectFileFor = (cwd, sid) => path.join(home, '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'), `${sid}.jsonl`);
await check('sdkReadDirFor:真实路径换算的目录名对得上才给(macOS / Windows 不分大小写;真实路径取不到时用原路径);原始路径对得上而真实路径对不上(符号链接)不给;换算超过 200 字符按截断名对(r219)', async () => {
  const sid = rid(); const b = builders(sid);
  const recs = [b.user(rid(), null, '问')];
  const file = path.join(PROJ, `${sid}.jsonl`);
  assert.equal(await reader.sdkReadDirFor(recs, file), WS, '对得上应给');
  assert.equal(await reader.sdkReadDirFor(recs, path.join(home, '.claude', 'projects', '-other-dir', `${sid}.jsonl`)), undefined, '对不上不给');
  assert.equal(await reader.sdkReadDirFor(recs), WS, '不给文件路径同改动前');
  const upper = path.join(home, '.claude', 'projects', HASH.toUpperCase(), `${sid}.jsonl`);
  for (const [platform, want] of [['darwin', WS], ['win32', WS], ['linux', undefined]]) assert.equal(await reader.sdkReadDirFor(recs, upper, platform), want, `大小写(${platform})`);
  const link = path.join(home, 'ws-link'); fs.symlinkSync(WS, link);
  assert.equal(await reader.sdkReadDirFor([{ ...recs[0], cwd: link }], file), link, '软链接的真实路径对得上应给,给的仍是记录里的原始 cwd');
  assert.equal(await reader.sdkReadDirFor([{ ...recs[0], cwd: link }], projectFileFor(link, sid)), undefined, '原始路径对得上、真实路径对不上(符号链接)不给:开发包只按真实路径找');
  const gone = path.join(home, 'gone');
  assert.equal(await reader.sdkReadDirFor([{ ...recs[0], cwd: gone }], projectFileFor(gone, sid)), gone, '工作目录已删除(真实路径取不到):同开发包改用原路径换算,对得上应给');
  assert.equal(await reader.sdkReadDirFor([{ ...recs[0], cwd: gone }], file), undefined, '工作目录已删除、原路径换算也对不上:不给');
  // r219:换算超过 200 字符时同开发包截断加校验码(前 200 字符 + - + 36 进制的 32 位字符串哈希),会话文件在截断名目录下就给。
  const longCwd = path.join(home, 'L'.repeat(240));
  let h = 0; for (let i = 0; i < longCwd.length; i++) h = (h << 5) - h + longCwd.charCodeAt(i) | 0;
  const truncatedFile = path.join(home, '.claude', 'projects', `${longCwd.replace(/[^A-Za-z0-9]/g, '-').slice(0, 200)}-${Math.abs(h).toString(36)}`, `${sid}.jsonl`);
  const asIsPath = async (p) => p;
  assert.equal(await reader.sdkReadDirFor([{ ...recs[0], cwd: longCwd }], truncatedFile, process.platform, asIsPath), longCwd, '换算超过 200 字符、会话文件在截断名目录下:应给');
  assert.equal(await reader.sdkReadDirFor([{ ...recs[0], cwd: longCwd }], projectFileFor(longCwd, sid), process.platform, asIsPath), undefined, '换算超过 200 字符、会话文件在不截断的长名目录下:不给');
  for (const f of [truncatedFile, projectFileFor(longCwd, sid)]) assert.equal(await reader.sdkReadDirFor([{ ...recs[0], cwd: longCwd }], f, 'win32', asIsPath), undefined, 'Windows 保持现状:超过 200 字符不给');
});
await check('sdkReadDirFor:真实路径异步取并限时 —— 一直不返回不给、出错改用原路径;同一路径上一次没返回时复用、不另起;不给文件路径或没有 cwd 时不解析,同改动前', async () => {
  const sid = rid(); const b = builders(sid);
  const recs = [b.user(rid(), null, '问')];
  const file = path.join(PROJ, `${sid}.jsonl`);
  let stuckCalls = 0;
  const stuck = () => { stuckCalls += 1; return new Promise(() => {}); };
  const t0 = Date.now();
  assert.equal(await reader.sdkReadDirFor(recs, file, process.platform, stuck), undefined, '解析一直不返回:到点按对不上');
  const waited = Date.now() - t0;
  assert.ok(waited < 2000, `应在限时内返回,实际 ${waited}ms`);
  assert.deepEqual(await Promise.all([reader.sdkReadDirFor(recs, file, process.platform, stuck), reader.sdkReadDirFor(recs, file, process.platform, stuck)]), [undefined, undefined]);
  assert.equal(stuckCalls, 1, '同一路径上一次没返回时复用,不另起解析');
  await reader.sdkReadDirFor([{ ...recs[0], cwd: path.join(home, 'stuck-other') }], file, process.platform, stuck);
  assert.equal(stuckCalls, 2, '别的路径另起');
  const eio = async () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); };
  assert.equal(await reader.sdkReadDirFor(recs, file, process.platform, eio), WS, '解析出错:同开发包改用原路径换算,对得上应给');
  assert.equal(await reader.sdkReadDirFor(recs, path.join(home, '.claude', 'projects', '-other-dir', `${sid}.jsonl`), process.platform, eio), undefined, '解析出错、原路径换算也对不上:不给');
  assert.equal(await reader.sdkReadDirFor(recs, file, process.platform, () => { throw new Error('sync'); }), WS, '解析同步抛错同解析出错');
  assert.equal(await reader.sdkReadDirFor(recs, file, process.platform, async () => ''), WS, '解析出空串同解析出错');
  let settledCalls = 0;
  const counted = async (p) => { settledCalls += 1; return p; };
  assert.equal(await reader.sdkReadDirFor(recs, file, process.platform, counted), WS);
  assert.equal(await reader.sdkReadDirFor(recs, file, process.platform, counted), WS);
  assert.equal(settledCalls, 2, '上一次返回了就另起,不复用旧结果');
  let idleCalls = 0;
  const never = () => { idleCalls += 1; return new Promise(() => {}); };
  assert.equal(await reader.sdkReadDirFor(recs, undefined, process.platform, never), WS, '不给文件路径同改动前');
  assert.equal(await reader.sdkReadDirFor(recs, null, process.platform, never), WS);
  assert.equal(await reader.sdkReadDirFor([], file, process.platform, never), undefined, '记录里没有 cwd 时不给');
  assert.equal(idleCalls, 0, '不给文件路径或没有 cwd 时不解析');
});
await check('sdkReadDirFor:NFC 与非 NFC 写法按开发包的规则 —— 只有 macOS 先把真实路径做 NFC 归一再换算', async () => {
  const sid = rid(); const b = builders(sid);
  const nfdCwd = path.join(home, 'cafe' + String.fromCharCode(0x301));
  const nfcCwd = path.join(home, 'caf' + String.fromCharCode(0xe9));
  assert.equal(nfdCwd.normalize('NFC'), nfcCwd);
  assert.notEqual(projectFileFor(nfdCwd, sid), projectFileFor(nfcCwd, sid), '两种写法换算出的目录名不同');
  const recs = [{ ...b.user(rid(), null, '问'), cwd: nfdCwd }];
  const asIs = async (p) => p;
  for (const [platform, inNfcDir, inNfdDir] of [['darwin', nfdCwd, undefined], ['linux', undefined, nfdCwd], ['win32', undefined, nfdCwd]]) {
    assert.equal(await reader.sdkReadDirFor(recs, projectFileFor(nfcCwd, sid), platform, asIs), inNfcDir, `会话文件在 NFC 写法的目录(${platform})`);
    assert.equal(await reader.sdkReadDirFor(recs, projectFileFor(nfdCwd, sid), platform, asIs), inNfdDir, `会话文件在非 NFC 写法的目录(${platform})`);
  }
});
await check('readCurrentBranch 带会话文件路径:对得上按 dir 读、对不上直接不给 dir 读,都读出这个会话的当前分支;不给文件路径时与改动前相同', async () => {
  const { sid, recs } = branched();
  const file = path.join(PROJ, `${sid}.jsonl`);
  const uuids = (msgs) => msgs.map((m) => m.uuid);
  const base = await reader.readCurrentBranch(sid, recs);
  assert.ok(Array.isArray(base) && base.length > 0, '不给文件路径应读出当前分支');
  assert.deepEqual(uuids(await reader.readCurrentBranch(sid, recs, file)), uuids(base));
  const moved = recs.map((r) => ({ ...r, cwd: path.join(home, 'elsewhere') }));
  assert.equal(await reader.sdkReadDirFor(moved, file), undefined);
  assert.deepEqual(uuids(await reader.readCurrentBranch(sid, moved, file)), uuids(base), '不给 dir 时按会话编号找到同一份');
});

// 同一会话编号在两个项目目录里各有一份(会话切进工作树后被复制进工作树的项目目录接着写):旧份只有第一轮、目录名靠前,
// 新份是旧份接着写了第二轮。会话文件放在各自记录里工作目录换算出的目录。
function twoCopies(oldCwd, newCwd) {
  const sid = rid(); const b = builders(sid); const [u1, a1, u2, a2] = Array.from({ length: 4 }, rid);
  const first = [{ ...b.user(u1, null, '第一问'), cwd: oldCwd }, { ...b.asst(a1, u1, '第一答'), cwd: oldCwd }];
  const newRecs = [...first, { ...b.user(u2, a1, '第二问'), cwd: newCwd }, { ...b.asst(a2, u2, '第二答'), cwd: newCwd }];
  const put = (cwd, recs) => {
    const f = projectFileFor(cwd, sid);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, `${recs.map((r) => JSON.stringify(r)).join('\n')}\n`);
    return f;
  };
  put(oldCwd, first);
  return { sid, newRecs, newFile: put(newCwd, newRecs), ids: { u1, a1, u2, a2 } };
}
const sdkModule = await import('@anthropic-ai/claude-agent-sdk');
const sdkReadNoDir = (sid) => sdkModule.getSessionMessages(sid, { includeSystemMessages: true });

console.log('[同一会话编号在两个项目目录里各有一份]');
await check('工作目录已删除、另一个项目目录里还有旧份:同开发包按原路径换算给 dir,读到这份的当前分支,读历史显示这份的全部消息', async () => {
  const tag = rid().slice(0, 8);
  const oldCwd = path.join(home, `dup-${tag}`, 'a-old'); const newCwd = path.join(home, `dup-${tag}`, 'z-new');
  fs.mkdirSync(oldCwd, { recursive: true }); fs.mkdirSync(newCwd, { recursive: true });
  const { sid, newRecs, newFile, ids } = twoCopies(oldCwd, newCwd);
  fs.rmSync(newCwd, { recursive: true });
  const all = [ids.u1, ids.a1, ids.u2, ids.a2];
  assert.deepEqual((await sdkReadNoDir(sid)).map((m) => m.uuid), [ids.u1, ids.a1], '前提:不给 dir 时开发包读到的是旧份');
  assert.equal(await reader.sdkReadDirFor(newRecs, newFile), newCwd, '原路径换算对得上,应给 dir');
  assert.deepEqual((await reader.readCurrentBranch(sid, newRecs, newFile)).map((m) => m.uuid), all, '应读到这份的当前分支');
  assert.deepEqual(shownUuids(await reader.getSessionMessages(sid, path.basename(path.dirname(newFile)))), all, '读历史应显示这份的全部消息');
  const own = await sdkModule.getSessionMessages(sid, { dir: newCwd, includeSystemMessages: true });
  assert.equal(br.sdkBranchForeignTo(newRecs, own), false, '这份自己的当前分支不判成不属于');
  assert.equal(br.sdkBranchForeignTo(newRecs, await sdkReadNoDir(sid)), true, '旧份只到这份的前一段:判成不属于');
  assert.equal(br.sdkBranchForeignTo(newRecs.slice(0, 2), own), true, '反过来:结果里有这份没有的编号,判成不属于');
});
await check('不给 dir 读到别的项目目录里的另一份:readCurrentBranch 返回 null(与读取失败同一口径),读历史一条不藏', async () => {
  const tag = rid().slice(0, 8);
  const oldCwd = path.join(home, `dup-${tag}`, 'a-old'); const target = path.join(home, `dup-${tag}`, 'm-target');
  const link = path.join(home, `dup-${tag}`, 'z-link');
  fs.mkdirSync(oldCwd, { recursive: true }); fs.mkdirSync(target, { recursive: true }); fs.symlinkSync(target, link);
  const { sid, newRecs, newFile, ids } = twoCopies(oldCwd, link);
  assert.equal(await reader.sdkReadDirFor(newRecs, newFile), undefined, '前提:cwd 是符号链接、真实路径对不上,不给 dir');
  assert.deepEqual((await sdkReadNoDir(sid)).map((m) => m.uuid), [ids.u1, ids.a1], '前提:不给 dir 时开发包读到的是旧份');
  assert.equal(await reader.readCurrentBranch(sid, newRecs, newFile), null, '读到的不属于这份,应返回 null');
  assert.deepEqual(shownUuids(await reader.getSessionMessages(sid, path.basename(path.dirname(newFile)))), [ids.u1, ids.a1, ids.u2, ids.a2], '读历史一条不藏');
  const [x1, x2] = [rid(), rid()];
  const forked = [{ uuid: ids.u1, type: 'user' }, { uuid: ids.a1, type: 'assistant' }, { uuid: x1, type: 'user' }, { uuid: x2, type: 'assistant' }];
  assert.equal(br.sdkBranchForeignTo(newRecs, forked), true, '那一份与这份分了叉:判成不属于');
  assert.equal(br.sdkBranchForeignTo(newRecs, []), false, '空结果不判(交给 sdk-empty)');
  assert.equal(br.sdkBranchForeignTo(newRecs, null), false);
});

// A1 那六种没有分支的会话形态(普通多轮 / 并行工具 / 并入 / 压缩 / 被中断 / 接口报错重试),记录构造同 helpers/fixtures.mjs
function formRecords(sid) {
  const b = builders(sid);
  const base = { isSidechain: false, userType: 'external', entrypoint: 'cli', cwd: WS, sessionId: sid, version: '2.1.331', gitBranch: '' };
  const usage = { input_tokens: 10, output_tokens: 1 };
  const asstAs = (uuid, parent, text, msgId) => { const r = b.asst(uuid, parent, text); r.message.id = msgId; return r; };
  const toolUse = (uuid, parent, toolId, msgId) => ({ ...base, parentUuid: parent, type: 'assistant', uuid, timestamp: ts(), message: { id: msgId || `msg_${uuid}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'tool_use', id: toolId, name: 'Bash', input: { command: 'echo hi' } }], stop_reason: 'tool_use', usage } });
  const toolResult = (uuid, parent, toolId) => ({ ...base, parentUuid: parent, type: 'user', uuid, timestamp: ts(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: 'hi', is_error: false }] }, toolUseResult: { stdout: 'hi' } });
  const d = () => rid();
  const [u1, a1, u2, a2, u3, a3, x, e1] = Array.from({ length: 8 }, d);
  const [r1, r2, r3, t1, t2, tu, tr, att, q, bd, sm] = Array.from({ length: 11 }, d);
  return {
    plain: [b.user(u1, null, '问1'), b.asst(a1, u1, '答1'), b.user(u2, a1, '问2'), b.asst(a2, u2, '答2'), b.user(u3, a2, '问3'), b.asst(a3, u3, '答3')],
    parallel: [b.user(u1, null, '并行工具问'), asstAs(r1, u1, '先说一句', 'msg_par'), toolUse(r2, r1, 'toolu_pa', 'msg_par'), toolUse(r3, r2, 'toolu_pb', 'msg_par'),
      toolResult(t1, r3, 'toolu_pa'), toolResult(t2, t1, 'toolu_pb'), b.asst(a2, t2, '并行完成')],
    fold: [b.user(u1, null, '带并入的问'), toolUse(tu, u1, 'toolu_f'), toolResult(tr, tu, 'toolu_f'),
      { ...base, parentUuid: tr, type: 'attachment', uuid: att, timestamp: ts(), attachment: { type: 'queued_command', prompt: '回合中并入的话', source_uuid: q } }, b.asst(a2, att, '并入后的回答')],
    compact: [b.user(u1, null, '问1'), b.asst(a1, u1, '答1'),
      { ...base, parentUuid: null, type: 'system', subtype: 'compact_boundary', uuid: bd, timestamp: ts(), content: 'Conversation compacted', isMeta: false, compactMetadata: { trigger: 'manual', preTokens: 1000 } },
      { ...base, parentUuid: bd, type: 'user', uuid: sm, timestamp: ts(), isCompactSummary: true, message: { role: 'user', content: '摘要:之前的对话已压缩。' } }, b.user(u2, sm, '压缩后的问'), b.asst(a2, u2, '压缩后的答')],
    interrupted: [b.user(u1, null, '被中断的问'), b.asst(a1, u1, '说到一半'), b.user(x, a1, [{ type: 'text', text: '[Request interrupted by user]' }]), b.user(u2, x, '中断之后的问'), b.asst(a2, u2, '中断之后的答')],
    apierror: [b.user(u1, null, '会遇到接口报错的问'), { ...b.asst(e1, u1, 'API Error: 529 overloaded_error'), isApiErrorMessage: true, error: 'unknown' }, b.user(u2, e1, '会遇到接口报错的问'), b.asst(a2, u2, '重试成功')],
  };
}
await check('只有一份记录时故意不给 dir:A1 六种形态都读出与给 dir 时相同的当前分支,不判成不属于', async () => {
  for (const name of ['plain', 'parallel', 'fold', 'compact', 'interrupted', 'apierror']) {
    const sid = rid();
    const recs = formRecords(sid)[name];
    writeSession(sid, recs);
    const file = path.join(PROJ, `${sid}.jsonl`);
    const withDir = await reader.readCurrentBranch(sid, recs, file);
    assert.ok(Array.isArray(withDir) && withDir.length > 0, `${name}:给 dir 应读得到`);
    assert.equal(br.sdkBranchForeignTo(recs, withDir), false, `${name}:自己的当前分支不判成不属于`);
    const moved = recs.map((r) => (typeof r.cwd === 'string' ? { ...r, cwd: path.join(home, `not-here-${name}`) } : r));
    assert.equal(await reader.sdkReadDirFor(moved, file), undefined, `${name}:前提:不给 dir`);
    const noDir = await reader.readCurrentBranch(sid, moved, file);
    assert.ok(Array.isArray(noDir), `${name}:不给 dir 读到的正确结果不应判成不属于`);
    assert.deepEqual(noDir.map((m) => m.uuid), withDir.map((m) => m.uuid), `${name}:与给 dir 时相同`);
  }
});

console.log('[读当前分支的缓存:文件没变不重读,只存调用方用到的字段]');
// 精简形态下各调用方的结果(与开发包原样结果对照用):session-branch.js 里吃开发包结果的全部导出函数
function consumersOf(recs, msgs) {
  const shape = (f) => ({ uuids: f.records.map((r) => r?.uuid ?? null), hidden: [...f.hiddenUuids].sort(), leaf: f.leafUuid });
  const out = { failure: br.sdkReadFailureOf(recs, msgs), leaf: br.leafUuidOf(msgs), foreign: br.sdkBranchForeignTo(recs, msgs), hasPrompt: br.branchHasPrompt(recs, msgs), filter: shape(br.branchFilter(recs, { sdkMessages: msgs })), plans: [] };
  const leaf = br.leafUuidOf(msgs);
  for (const r of recs) {
    if (!r || typeof r.uuid !== 'string') continue;
    const point = { v: 1, forkAtUuid: r.uuid, leafUuid: leaf };
    out.plans.push(br.isRewindPointLive(point, recs, msgs), shape(br.branchFilter(recs, { sdkMessages: msgs, rewindPoint: point })));
    out.plans.push(br.planNativeRewind({ records: recs, sdkMessages: msgs, params: { uuid: r.uuid } }));
    if (typeof r.timestamp === 'string') out.plans.push(br.planNativeRewind({ records: recs, sdkMessages: msgs, params: { fromTimestamp: r.timestamp } }));
    for (const blk of Array.isArray(r.message?.content) ? r.message.content : []) if (blk?.type === 'tool_use') out.plans.push(br.planNativeRewind({ records: recs, sdkMessages: msgs, params: { toolUseId: blk.id } }));
  }
  return out;
}
const fakeRead = (msgs) => { const f = async (sid, opts) => { f.calls.push(opts); await new Promise((r) => setTimeout(r, 20)); return typeof msgs === 'function' ? msgs() : msgs; }; f.calls = []; return f; };
const sessionFile = (sid) => path.join(PROJ, `${sid}.jsonl`);
const asSdk = (recs) => recs.filter((r) => r.type === 'user' || r.type === 'assistant').map((r) => ({ type: r.type, uuid: r.uuid, session_id: r.sessionId, message: r.message, parent_tool_use_id: null, timestamp: r.timestamp }));

await check('精简形态:readCurrentBranch 的结果只含 type / uuid / timestamp / isQueuedCommand、数组与元素冻结;各调用方结果与开发包原样结果逐字段相同(A1 六种形态 + 带废弃分支)', async () => {
  const cases = Object.entries(formRecords(rid())).map(([name]) => { const sid = rid(); return [name, sid, formRecords(sid)[name]]; });
  const br1 = branched(); cases.push(['branched', br1.sid, br1.recs]);
  for (const [name, sid, recs] of cases) {
    writeSession(sid, recs);
    const raw = await sdkModule.getSessionMessages(sid, { dir: WS, includeSystemMessages: true });
    const slim = await reader.readCurrentBranch(sid, recs, sessionFile(sid));
    assert.ok(Object.isFrozen(slim) && slim.every((m) => Object.isFrozen(m)), `${name}:应冻结`);
    for (const m of slim) for (const k of Object.keys(m)) assert.ok(['type', 'uuid', 'timestamp', 'isQueuedCommand'].includes(k), `${name}:多了字段 ${k}`);
    assert.deepEqual(consumersOf(recs, slim), consumersOf(recs, raw), `${name}:精简前后结果应相同`);
    assert.deepEqual(await reader.readCurrentBranch(sid, recs, sessionFile(sid)), slim, `${name}:命中缓存的结果与第一次相同`);
  }
});
await check('没变时第二次不再读;追加一行后重读;改不动返回值、缓存不受影响;读取失败与不给 dir 的读取不缓存', async () => {
  const { sid, recs } = branched();
  const read = fakeRead(asSdk(recs));
  const first = await reader.readCurrentBranch(sid, recs, sessionFile(sid), { sdkRead: read });
  const second = await reader.readCurrentBranch(sid, recs, sessionFile(sid), { sdkRead: read });
  assert.equal(read.calls.length, 1, '文件没变,第二次不应再调读取函数');
  assert.equal(read.calls[0].dir, WS, '前提:给了 dir');
  assert.throws(() => { second.push({ type: 'user', uuid: 'x' }); }, TypeError);
  assert.throws(() => { second[0].uuid = 'x'; }, TypeError);
  assert.deepEqual((await reader.readCurrentBranch(sid, recs, sessionFile(sid), { sdkRead: read })).map((m) => m.uuid), first.map((m) => m.uuid));
  fs.appendFileSync(sessionFile(sid), `${JSON.stringify({ type: 'custom-title', customTitle: '新名', sessionId: sid })}\n`);
  await reader.readCurrentBranch(sid, recs, sessionFile(sid), { sdkRead: read });
  assert.equal(read.calls.length, 2, '追加一行后应重读');
  const bad = fakeRead(null);
  const sid2 = rid(); const recs2 = formRecords(sid2).plain; writeSession(sid2, recs2);
  assert.equal(await reader.readCurrentBranch(sid2, recs2, sessionFile(sid2), { sdkRead: bad }), null);
  assert.equal(await reader.readCurrentBranch(sid2, recs2, sessionFile(sid2), { sdkRead: bad }), null);
  assert.equal(bad.calls.length, 2, '读取失败不缓存');
  const sid3 = rid(); const recs3 = formRecords(sid3).plain; writeSession(sid3, recs3);
  assert.equal(await reader.readCurrentBranch(sid3, recs3, sessionFile(sid3), { sdkRead: fakeRead(() => { throw new Error('读坏了'); }) }), null, '读取抛错返回 null');
  const moved = recs2.map((r) => ({ ...r, cwd: path.join(home, 'not-here-cache') }));
  const noDir = fakeRead(asSdk(recs2));
  for (let i = 0; i < 2; i++) assert.deepEqual((await reader.readCurrentBranch(sid2, moved, sessionFile(sid2), { sdkRead: noDir })).map((m) => m.uuid), recs2.map((r) => r.uuid));
  assert.deepEqual(noDir.calls.map((o) => o.dir), [undefined, undefined], '不给 dir 的读取每次都读');
});
await check('同时来的两次读取只读一次;超过 8 份按最近使用淘汰', async () => {
  const { sid, recs } = branched();
  const read = fakeRead(asSdk(recs));
  const [a, b] = await Promise.all([1, 2].map(() => reader.readCurrentBranch(sid, recs, sessionFile(sid), { sdkRead: read })));
  assert.equal(read.calls.length, 1, '并发两次应只读一次');
  assert.deepEqual(a, b);
  const files = Array.from({ length: 9 }, () => { const s = rid(); const r = formRecords(s).plain; writeSession(s, r); return [s, r, fakeRead(asSdk(r))]; });
  const open = ([s, r, f]) => reader.readCurrentBranch(s, r, sessionFile(s), { sdkRead: f });
  for (const x of files.slice(0, 8)) await open(x);
  await open(files[0]);
  assert.equal(files[0][2].calls.length, 1, '8 份以内命中');
  await open(files[8]);
  await open(files[0]);
  await open(files[1]);
  assert.deepEqual(files.map((x) => x[2].calls.length), [1, 2, 1, 1, 1, 1, 1, 1, 1], '第 9 份进来时淘汰最久没用的第 2 份,刚用过的第 1 份留下');
});

fs.rmSync(home, { recursive: true, force: true });
const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
