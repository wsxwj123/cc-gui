// check-r221-dir-candidates:读当前分支给开发包的 dir —— 最后一条工作目录对不上时,从新到旧往前找对得上的(r221)。
// node tests/unit/check-r221-dir-candidates.mjs
// 只调 server/services/session-reader.js 的 sdkReadDirFor:真实路径解析全部注入(realpathOf,记下每次解析的路径),
// 会话文件路径只用来取所在目录名、不落盘。HOME 指向 mkdtemp 临时目录(不读真实 ~/.claude、~/.claude-gui),结束时删掉。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r221-dir-')));
process.env.HOME = home; process.env.USERPROFILE = home; process.env.CLAUDE_CONFIG_DIR = path.join(home, '.claude');
for (const k of Object.keys(process.env)) if (k.startsWith('ANTHROPIC_')) delete process.env[k];
const { sdkReadDirFor } = await import('../../server/services/session-reader.js');

const results = [];
async function check(name, fn) {
  try { await fn(); results.push(true); console.log(`  ok  ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 4).join('\n       ')}`); }
}

const SID = '6f1d2c3b-0a4e-4f5a-8b7c-9d0e1f2a3b4c';
const W = '/work/proj';        // 会话所在目录
const SUB = `${W}/sub`;        // 会话里在终端换到的子目录
const nameOf = (p) => p.replace(/[^A-Za-z0-9]/g, '-');
const fileIn = (dirName) => path.join(home, '.claude', 'projects', dirName, `${SID}.jsonl`);
// 按从旧到新排的工作目录造记录;null 表示这条不带 cwd
const recsOf = (cwds) => cwds.map((cwd, i) => (cwd === null ? { type: 'system', uuid: `s${i}` } : { type: i % 2 ? 'assistant' : 'user', uuid: `u${i}`, cwd }));
// 注入的解析函数:记下每次解析的路径,结果由 behave 定(缺省原样返回,即路径本身就是真实路径)。每次新建,互不复用在途解析。
function resolver(behave = (p) => p) {
  const calls = [];
  return { calls, fn: (p) => { calls.push(p); return behave(p); } };
}
const enoent = (p) => Promise.reject(Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' }));
const P = 'darwin';

console.log('[最后一条工作目录对不上:从新到旧往前找,第一个对得上的就给]');
await check('最后一条对不上、更早一条对得上:给更早那条的原始 cwd;从新到旧逐个解析,对得上就停,更早的不再解析', async () => {
  const r1 = resolver();
  assert.equal(await sdkReadDirFor(recsOf([W, W, W, W, SUB, SUB]), fileIn(nameOf(W)), P, r1.fn), W);
  assert.deepEqual(r1.calls, [SUB, W], '每个不同的 cwd 解析一次,先新后旧');
  const ALIAS = '/work/alias'; // 真实路径就是 W 的别名,排在最旧:找到较新的 W 就停,别名不解析
  const r2 = resolver((p) => (p === ALIAS ? W : p));
  assert.equal(await sdkReadDirFor(recsOf([ALIAS, W, null, `${W}/a`, null, `${W}/b`]), fileIn(nameOf(W)), P, r2.fn), W);
  assert.deepEqual(r2.calls, [`${W}/b`, `${W}/a`, W]);
  const r3 = resolver((p) => (p === ALIAS ? W : p));
  assert.equal(await sdkReadDirFor(recsOf([ALIAS, SUB]), fileIn(nameOf(W)), P, r3.fn), ALIAS, '更早那条的真实路径对得上:给记录里的原始 cwd');
  const r4 = resolver(enoent);
  assert.equal(await sdkReadDirFor(recsOf([W, SUB]), fileIn(nameOf(W)), P, r4.fn), W, '两个目录都已删除:同开发包改用原路径换算,更早那条对得上就给');
  assert.deepEqual(r4.calls, [SUB, W]);
  const r5 = resolver();
  const mixed = [{ type: 'user', cwd: W }, null, 'x', 7, { type: 'system' }, { type: 'user', cwd: '' }, { type: 'user', cwd: SUB }, { type: 'summary' }];
  assert.equal(await sdkReadDirFor(mixed, fileIn(nameOf(W)), P, r5.fn), W, '不带 cwd 的记录、不是对象的元素跳过');
  assert.deepEqual(r5.calls, [SUB, W]);
  const upper = fileIn(nameOf(W).toUpperCase());
  assert.equal(await sdkReadDirFor(recsOf([W, SUB]), upper, 'darwin', resolver().fn), W, '更早那条只差大小写:macOS 算对得上');
  const r6 = resolver();
  assert.equal(await sdkReadDirFor(recsOf([W, SUB]), upper, 'linux', r6.fn), undefined, '更早那条只差大小写:Linux 不算');
  assert.deepEqual(r6.calls, [SUB, W]);
});
await check('都对不上:返回 undefined,每个不同的 cwd 只解析一次;更早那条原始路径对得上而真实路径对不上(符号链接)同改前按对不上', async () => {
  const [A, B, C] = ['/work/a', '/work/b', '/work/c'];
  const r1 = resolver();
  assert.equal(await sdkReadDirFor(recsOf([A, B, C, A, B]), fileIn(nameOf(W)), P, r1.fn), undefined);
  assert.deepEqual(r1.calls, [B, A, C]);
  const LINK = '/work/link';
  const r2 = resolver((p) => (p === LINK ? '/elsewhere/real' : p));
  assert.equal(await sdkReadDirFor(recsOf([LINK, SUB]), fileIn(nameOf(LINK)), P, r2.fn), undefined);
  assert.deepEqual(r2.calls, [SUB, LINK]);
});

console.log('[往前找的上限与停止条件]');
await check('去重后最多看 16 个不同的 cwd(含最后那条):对得上的是第 17 个时不给、也不解析它;是第 16 个时给;重复出现的不计数', async () => {
  const many = Array.from({ length: 17 }, (_, i) => `/work/c${String(i).padStart(2, '0')}`); // many[0] 最旧
  const r1 = resolver();
  assert.equal(await sdkReadDirFor(recsOf(many), fileIn(nameOf(many[0])), P, r1.fn), undefined, '第 17 个');
  assert.deepEqual(r1.calls, many.slice(1).reverse(), '只解析较新的 16 个');
  const r2 = resolver();
  assert.equal(await sdkReadDirFor(recsOf(many), fileIn(nameOf(many[1])), P, r2.fn), many[1], '第 16 个');
  assert.equal(r2.calls.length, 16);
  // 最旧一条是 W,之后 120 条在 15 个不同的目录间轮换:W 是第 16 个不同的 cwd
  const r3 = resolver();
  assert.equal(await sdkReadDirFor(recsOf([W, ...Array.from({ length: 120 }, (_, i) => many[2 + (i % 15)])]), fileIn(nameOf(W)), P, r3.fn), W);
  assert.equal(r3.calls.length, 16);
  assert.equal(new Set(r3.calls).size, 16, '重复出现的 cwd 不重复解析');
  // 之后 120 条在 16 个不同的目录间轮换:W 成了第 17 个
  const r4 = resolver();
  assert.equal(await sdkReadDirFor(recsOf([W, ...Array.from({ length: 120 }, (_, i) => many[1 + (i % 16)])]), fileIn(nameOf(W)), P, r4.fn), undefined);
  assert.equal(r4.calls.length, 16);
  assert.ok(!r4.calls.includes(W), 'W 不解析');
});
await check('中途解析超时就停:返回 undefined,更早的不再解析,只多等一次超时;最后一条就超时同改前,只解析它', async () => {
  const STUCK = '/net/stuck';
  const r1 = resolver((p) => (p === STUCK ? new Promise(() => {}) : p));
  const t0 = Date.now();
  assert.equal(await sdkReadDirFor(recsOf([W, STUCK, SUB]), fileIn(nameOf(W)), P, r1.fn), undefined);
  const waited = Date.now() - t0;
  assert.deepEqual(r1.calls, [SUB, STUCK], '超时后不再解析更早的 W');
  assert.ok(waited < 1500, `应在一次限时内返回,实际 ${waited}ms`);
  const r2 = resolver((p) => (p === SUB ? new Promise(() => {}) : p));
  assert.equal(await sdkReadDirFor(recsOf([W, SUB]), fileIn(nameOf(W)), P, r2.fn), undefined);
  assert.deepEqual(r2.calls, [SUB]);
});
await check('最后一条对得上时只解析这一个,同改前(macOS 上只差大小写、目录已删除用原路径也一样);不给文件路径时给最后一条、不解析', async () => {
  const r1 = resolver();
  assert.equal(await sdkReadDirFor(recsOf(['/work/a', '/work/b', W, null, W]), fileIn(nameOf(W)), P, r1.fn), W);
  assert.deepEqual(r1.calls, [W]);
  const r2 = resolver();
  assert.equal(await sdkReadDirFor(recsOf([SUB, W]), fileIn(nameOf(W).toUpperCase()), 'darwin', r2.fn), W);
  assert.deepEqual(r2.calls, [W]);
  const r3 = resolver(enoent);
  assert.equal(await sdkReadDirFor(recsOf([SUB, W]), fileIn(nameOf(W)), P, r3.fn), W);
  assert.deepEqual(r3.calls, [W]);
  const r4 = resolver();
  assert.equal(await sdkReadDirFor(recsOf([W, SUB]), undefined, P, r4.fn), SUB);
  assert.deepEqual(r4.calls, []);
});

console.log('[整次调用共用一个期限:每个候选取真实路径只给剩下的时间]');
// 慢的解析:ms 毫秒后才返回路径本身(同 resolver 缺省,路径本身就是真实路径)
const slowly = (ms) => (p) => new Promise((done) => setTimeout(done, ms, p));
await check('16 个不同候选取真实路径各 400 ms 才返回、都对不上:整次调用 1 秒内返回 undefined(各自限时的话要 6 秒多)', async () => {
  const cands = Array.from({ length: 16 }, (_, i) => `/slow/c${String(i).padStart(2, '0')}`);
  const r = resolver(slowly(400));
  const t0 = Date.now();
  assert.equal(await sdkReadDirFor(recsOf(cands), fileIn(nameOf(W)), P, r.fn), undefined);
  const waited = Date.now() - t0;
  assert.ok(waited < 1000, `整次调用应在 1 秒内返回,实际 ${waited}ms`);
  assert.ok(r.calls.length >= 1 && r.calls.length <= 2, `期限内最多解析到第二个候选,实际解析了 ${r.calls.length} 个`);
  assert.equal(r.calls[0], cands[15], '先解析最后一条');
});
await check('期限用完之前已经对上的照常返回:最后一条 100 ms 对不上、更早一条 100 ms 对得上 → 给更早那条', async () => {
  const r = resolver(slowly(100));
  assert.equal(await sdkReadDirFor(recsOf([W, SUB]), fileIn(nameOf(W)), P, r.fn), W);
  assert.deepEqual(r.calls, [SUB, W]);
});
await check('期限在对上之前用完:返回 undefined,对得上的那条不再解析(解析超时、剩余时间不大于 0 两种情形)', async () => {
  const [A, B] = ['/work/a', '/work/b'];
  // 较新的两条各 300 ms 对不上,最旧的 W 立即对得上:第二条只剩约 200 ms,到点按超时处理
  const r1 = resolver((p) => (p === W ? p : slowly(300)(p)));
  assert.equal(await sdkReadDirFor(recsOf([W, B, A]), fileIn(nameOf(W)), P, r1.fn), undefined);
  assert.equal(r1.calls[0], A);
  assert.ok(!r1.calls.includes(W), 'W 不解析');
  // 最后一条的解析同步占住 520 ms 才返回(返回时期限已过,超时计时器还没来得及触发):更早的 W 不再交给 realpathOf
  const r2 = resolver((p) => {
    if (p === SUB) { const end = Date.now() + 520; while (Date.now() < end); }
    return p;
  });
  assert.equal(await sdkReadDirFor(recsOf([W, SUB]), fileIn(nameOf(W)), P, r2.fn), undefined);
  assert.deepEqual(r2.calls, [SUB]);
});

console.log('[Windows:换算规则同改前,只多了往前找]');
await check('win32:换算超过 200 字符仍按对不上(会话文件在截断名或全名目录都一样);更早一条对得上就给它;不分大小写', async () => {
  const WW = 'C:\\work\\proj';
  const LONG = `C:\\work\\${'L'.repeat(240)}`;
  const fullName = nameOf(LONG);
  let h = 0; for (let i = 0; i < LONG.length; i++) h = (h << 5) - h + LONG.charCodeAt(i) | 0;
  const truncatedName = `${fullName.slice(0, 200)}-${Math.abs(h).toString(36)}`;
  for (const dirName of [fullName, truncatedName]) {
    const r1 = resolver();
    assert.equal(await sdkReadDirFor(recsOf([LONG]), fileIn(dirName), 'win32', r1.fn), undefined, '只有这一条:同改前不给');
    assert.deepEqual(r1.calls, [LONG]);
    const r2 = resolver();
    assert.equal(await sdkReadDirFor(recsOf([WW, LONG]), fileIn(dirName), 'win32', r2.fn), undefined, '更早一条也对不上:不给');
    assert.deepEqual(r2.calls, [LONG, WW]);
  }
  const r3 = resolver();
  assert.equal(await sdkReadDirFor(recsOf([WW, LONG]), fileIn(nameOf(WW).toUpperCase()), 'win32', r3.fn), WW, '最后一条超长按对不上,往前找到对得上的');
  assert.deepEqual(r3.calls, [LONG, WW]);
  const r4 = resolver();
  assert.equal(await sdkReadDirFor(recsOf([LONG, WW]), fileIn(nameOf(WW).toLowerCase()), 'win32', r4.fn), WW, '最后一条对得上:只解析这一个');
  assert.deepEqual(r4.calls, [WW]);
});

await check('win32:往前找时跳过以两个路径分隔符开头的 cwd(网络共享路径、长路径与设备路径前缀,斜杠任意组合),不交给 realpathOf、不计入 16 个;最后一条也跳过(r243 改,R221-1;原为不论什么形态照常解析一次);macOS / Linux 不按形态跳过', async () => {
  const WW = 'C:\\work\\proj';
  const LOCAL = 'C:\\work\\proj\\sub';
  const SHARES = ['\\\\server\\share\\proj', '//server/share/proj', '\\\\?\\C:\\work\\proj', '\\\\.\\pipe\\x', '\\/server\\share', '/\\server/share'];
  const r1 = resolver();
  assert.equal(await sdkReadDirFor(recsOf([WW, ...SHARES, LOCAL]), fileIn(nameOf(WW)), 'win32', r1.fn), WW, '其后更早的本地候选照常解析、对得上就给');
  assert.deepEqual(r1.calls, [LOCAL, WW], '网络共享路径等候选不交给 realpathOf');
  // 较新的 15 个本地候选都对不上、更早夹着 6 个跳过的:WW 是第 16 个取真实路径的,照样给
  const locals = Array.from({ length: 15 }, (_, i) => `C:\\work\\c${String(i).padStart(2, '0')}`);
  const r2 = resolver();
  assert.equal(await sdkReadDirFor(recsOf([WW, ...SHARES, ...locals]), fileIn(nameOf(WW)), 'win32', r2.fn), WW, '跳过的不计入 16 个');
  assert.deepEqual(r2.calls, [...locals].reverse().concat(WW));
  // r243 改(R221-1):最后一条是网络共享路径也跳过、不交给 realpathOf(原断言:同改前照常解析一次,对得上就给它);
  // 全部跳过或对不上时返回 undefined,读取不带 dir,开发包按会话编号找会话文件、不解析 cwd。
  const UNC = SHARES[0];
  const r3 = resolver();
  assert.equal(await sdkReadDirFor(recsOf([WW, UNC]), fileIn(nameOf(WW)), 'win32', r3.fn), WW);
  assert.deepEqual(r3.calls, [WW]);
  const r4 = resolver();
  assert.equal(await sdkReadDirFor(recsOf([WW, UNC]), fileIn(nameOf(UNC)), 'win32', r4.fn), undefined, '最后一条对得上也不给:不带 dir 读');
  assert.deepEqual(r4.calls, [WW]);
  for (const platform of ['darwin', 'linux']) {
    const r5 = resolver();
    assert.equal(await sdkReadDirFor(recsOf([W, '//server/share', SUB]), fileIn(nameOf(W)), platform, r5.fn), W);
    assert.deepEqual(r5.calls, [SUB, '//server/share', W], `${platform} 不按路径形态跳过`);
  }
});

fs.rmSync(home, { recursive: true, force: true });
const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
