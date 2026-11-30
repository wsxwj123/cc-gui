// check-r219-reader-filter:会话列表与工作区计数按 .cgui-meta.json 的登记 cwd 过滤(r219 方案 4.1;开发自写单测 ② 的列表一侧)。
// node tests/unit/check-r219-reader-filter.mjs
// 在临时家目录里(HOME 指向系统临时目录物理路径下的 mkdtemp 目录,不读真实 ~/.claude)写登记与合成会话,
// 经 server/services/session-reader.js 的 listProjects / listSessions 读。区分大小写的卷在本机造不出来,
// 那一条(/V/Proj 与 /V/proj 两个目录)由 check-r219-dirname.mjs 对共用判据 sameDirectoryPath 注入 realpath 覆盖。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r219-reader-filter-')));
const home = path.join(TMP, 'home');
fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
process.env.HOME = home; process.env.USERPROFILE = home; process.env.CLAUDE_CONFIG_DIR = path.join(home, '.claude');
for (const k of Object.keys(process.env)) if (k.startsWith('ANTHROPIC_')) delete process.env[k];
const reader = await import('../../server/services/session-reader.js');

const results = [];
async function check(name, fn) {
  try { await fn(); results.push(true); console.log(`  ok  ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 4).join('\n       ')}`); }
}
const PROJECTS = path.join(home, '.claude', 'projects');
const WS = path.join(TMP, 'ws');
const legacy = (s) => s.replace(/[^A-Za-z0-9]/g, '-');
const mk = (p) => { fs.mkdirSync(p, { recursive: true }); return p; };
const ACUTE = String.fromCharCode(0x301);
const E_ACUTE = String.fromCharCode(0xe9);
let clock = Date.parse('2026-11-30T00:00:00.000Z');
const ts = () => new Date((clock += 1000)).toISOString();
function register(dirName, cwd) {
  mk(path.join(PROJECTS, dirName));
  fs.writeFileSync(path.join(PROJECTS, dirName, '.cgui-meta.json'), JSON.stringify({ cwd, addedAt: Date.now() }, null, 2) + '\n');
}
function writeSession(dirName, cwd, text) {
  const sid = crypto.randomUUID(); const u = crypto.randomUUID(); const a = crypto.randomUUID();
  const base = { isSidechain: false, userType: 'external', entrypoint: 'cli', sessionId: sid, version: '2.1.331', gitBranch: '', ...(cwd ? { cwd } : {}) };
  const answer = (uuid, parentUuid) => ({ ...base, type: 'assistant', uuid, parentUuid, timestamp: ts(), message: { id: `msg_${uuid.slice(0, 8)}`, type: 'message', role: 'assistant', model: 'claude-test', content: [{ type: 'text', text: '答' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } } });
  const u2 = crypto.randomUUID();
  // 会话列表不列不足 3 行的会话文件:写两轮。
  const lines = [
    { ...base, type: 'user', uuid: u, parentUuid: null, timestamp: ts(), message: { role: 'user', content: text } },
    answer(a, u),
    { ...base, type: 'user', uuid: u2, parentUuid: a, timestamp: ts(), message: { role: 'user', content: '再问' } },
    answer(crypto.randomUUID(), u2),
  ];
  mk(path.join(PROJECTS, dirName));
  fs.writeFileSync(path.join(PROJECTS, dirName, `${sid}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return sid;
}
const projectOf = async (hash) => (await reader.listProjects()).filter((p) => p.hash === hash);
const sessionIds = async (hash) => (await reader.listSessions(hash)).map((s) => s.id ?? s.sessionId).sort();

await check('登记的是符号链接路径、会话记录是真实路径:同一个目录,列出且计数(改前全被滤掉)', async () => {
  const real = mk(path.join(WS, 'real-a')); const link = path.join(WS, 'link-a'); fs.symlinkSync(real, link);
  const name = legacy(real); register(name, link);
  const sid = writeSession(name, real, '符号链接');
  assert.deepEqual(await sessionIds(name), [sid]);
  const [p] = await projectOf(name);
  assert.equal(p.sessionCount, 1); assert.equal(p.path, link, '列表 path 仍是登记的 cwd');
});
await check('登记与会话记录逐字相同:快路径列出;记录里没有 cwd 的会话照旧留下', async () => {
  const real = mk(path.join(WS, 'plain-b')); const name = legacy(real); register(name, real);
  const sids = [writeSession(name, real, '同串'), writeSession(name, null, '无 cwd')].sort();
  assert.deepEqual(await sessionIds(name), sids);
  assert.equal((await projectOf(name))[0].sessionCount, 2);
});
await check('去重守卫:两个不同的真实目录撞成同一个目录名,另一个目录的会话不列出、不计数;另一个目录删掉之后仍不列出', async () => {
  const mine = mk(path.join(WS, '甲乙')); const other = mk(path.join(WS, '丙丁'));
  const name = legacy(mine); assert.equal(name, legacy(other));
  register(name, mine);
  const keep = writeSession(name, mine, '我的'); writeSession(name, other, '别人的');
  assert.deepEqual(await sessionIds(name), [keep]);
  assert.equal((await projectOf(name))[0].sessionCount, 1);
  fs.rmdirSync(other);
  assert.deepEqual(await sessionIds(name), [keep], '删掉之后');
  assert.equal((await projectOf(name))[0].sessionCount, 1);
});
await check('分解 / 合成形式、大小写不同的登记(macOS 默认的盘):同一个目录,列出', async () => {
  if (process.platform !== 'darwin') { console.log('       SKIP 非 macOS'); return; }
  const nfd = mk(path.join(WS, 'caf' + 'e' + ACUTE + '-c')); const nfc = path.join(WS, 'caf' + E_ACUTE + '-c');
  const name = legacy(WS) + '-caf--c'; register(name, nfd);
  const sid = writeSession(name, nfc, '分解形式登记');
  assert.deepEqual(await sessionIds(name), [sid]);
  const disk = mk(path.join(WS, 'case-d'));
  if (!fs.existsSync(path.join(WS, 'CASE-D'))) { console.log('       SKIP 大小写一项:盘区分大小写'); return; }
  const caseName = legacy(path.join(WS, 'CASE-D')); register(caseName, path.join(WS, 'CASE-D'));
  const sid2 = writeSession(caseName, disk, '大小写');
  assert.deepEqual(await sessionIds(caseName), [sid2]);
  assert.equal((await projectOf(caseName))[0].sessionCount, 1);
});
await check('旧登记:目录里只有 .cgui-meta.json 时照常列出、0 条会话;目录与文件内容不变', async () => {
  const real = mk(path.join(WS, 'real-e')); const link = path.join(WS, 'link-e'); fs.symlinkSync(real, link);
  const oldName = legacy(link); register(oldName, link);
  const before = fs.readFileSync(path.join(PROJECTS, oldName, '.cgui-meta.json'), 'utf8');
  assert.deepEqual(await sessionIds(oldName), []);
  const [p] = await projectOf(oldName);
  assert.equal(p.path, link); assert.equal(p.sessionCount, 0);
  assert.equal(fs.readFileSync(path.join(PROJECTS, oldName, '.cgui-meta.json'), 'utf8'), before);
  assert.deepEqual(fs.readdirSync(path.join(PROJECTS, oldName)), ['.cgui-meta.json']);
});

fs.rmSync(TMP, { recursive: true, force: true });
const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
