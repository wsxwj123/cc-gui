// check-r219-dirname:工作目录 → 会话目录名的共用换算(r219 方案第 1 节、4.3、4.7;开发自写单测 ①②③④⑥)。
// node tests/unit/check-r219-dirname.mjs
// 测 server/utils/safe-path.js 的 projectDirNameOf / resolveProjectDirName / sameProjectDirName / sameDirectoryPath /
// isKnownClaudeWorkspaceWith。夹具建在系统临时目录的物理路径下;projects 目录一律注入临时目录,不读真实 ~/.claude。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const {
  projectDirNameOf, resolveProjectDirName, sameProjectDirName, sameDirectoryPath, isKnownClaudeWorkspaceWith, PROJECT_DIR_NAME_MAX,
} = await import('../../server/utils/safe-path.js');

const results = [];
async function check(name, fn) {
  try { await fn(); results.push(true); console.log(`  ok  ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 4).join('\n       ')}`); }
}
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r219-dirname-')));
const WS = path.join(TMP, 'ws');
const PROJECTS = path.join(TMP, 'home', '.claude', 'projects');
fs.mkdirSync(WS, { recursive: true }); fs.mkdirSync(PROJECTS, { recursive: true });
const legacy = (s) => s.replace(/[^A-Za-z0-9]/g, '-');
const ACUTE = String.fromCharCode(0x301);
const E_ACUTE = String.fromCharCode(0xe9);
const opts = (extra = {}) => ({ projectsDir: PROJECTS, ...extra });
const mk = (p) => { fs.mkdirSync(p, { recursive: true }); return p; };
const isMac = process.platform === 'darwin';
// 临时目录所在的盘分不分大小写(macOS 默认不分)。
const caseInsensitiveDisk = fs.existsSync(mk(path.join(WS, 'case-probe')).replace('case-probe', 'CASE-PROBE'));
const spy = () => { const calls = []; const fn = async (p) => { calls.push(p); throw new Error('不该取真实路径'); }; fn.calls = calls; return fn; };

console.log('[① 命令行的换算:方案第 0 节 7 种情形与行为清单记号里的两个示例]');
await check('示例:/r219-example/ + abcdefghij×20 + /tail(219 字符,不存在)→ 前 200 字符 + -jh5hog,共 207 字符', async () => {
  const p = '/r219-example/' + 'abcdefghij'.repeat(20) + '/tail';
  assert.equal(p.length, 219);
  const want = legacy(p).slice(0, 200) + '-jh5hog';
  for (const platform of ['darwin', 'linux']) {
    assert.equal(projectDirNameOf(p, platform), want, platform);
    const r = await resolveProjectDirName(p, opts({ platform }));
    assert.deepEqual(r, { name: want, canonical: p, timedOut: false }, `resolve(${platform})`);
  }
  assert.equal(want.length, 207);
});
await check('示例:/r219-example/caf + e + 组合重音符 → macOS 先合成再换算得 -r219-example-caf-(旧规则 -r219-example-cafe-);Linux 不合成', async () => {
  const p = '/r219-example/caf' + 'e' + ACUTE;
  assert.equal(projectDirNameOf(p, 'darwin'), '-r219-example-caf-');
  assert.equal(legacy(p), '-r219-example-cafe-');
  assert.equal(projectDirNameOf(p, 'linux'), '-r219-example-cafe-');
  assert.equal((await resolveProjectDirName(p, opts({ platform: 'darwin' }))).name, '-r219-example-caf-');
});
await check('(c) 超长:实验里命令行实际写的目录名(前 200 字符 + -b3d93p)', async () => {
  const p = '/private/var/folders/zx/7q01m54d2cj8qdv6kpd698080000gn/T/cgui-repro-ws/r219-native-20261130-151345/ws/long/'
    + Array.from({ length: 10 }, (_, i) => `segment-${String(i + 1).padStart(2, '0')}-abcdefghij`).join('/');
  assert.equal(p.length, 326);
  assert.equal(projectDirNameOf(p, 'darwin'), legacy(p).slice(0, PROJECT_DIR_NAME_MAX) + '-b3d93p');
  // 真实存在的超长目录:按真实路径换算,截断名不超过 207 字符。
  const deep = mk(path.join(WS, ...Array.from({ length: 12 }, (_, i) => `seg-${i}-abcdefghijklmnop`)));
  const r = await resolveProjectDirName(deep, opts());
  assert.ok(legacy(deep).length > 200 && r.name.length <= 207 && r.name.startsWith(legacy(deep).slice(0, 200) + '-'), r.name);
  assert.equal(r.name, projectDirNameOf(deep));
});
await check('(a) 普通路径:与旧规则逐字相同;末尾斜杠去掉;(f) git 仓库子目录、(g) 工作树都按工作目录本身换算', async () => {
  const plain = mk(path.join(WS, 'plain a 中文'));
  for (const input of [plain, plain + '/', plain + '//']) assert.deepEqual(await resolveProjectDirName(input, opts()), { name: legacy(plain), canonical: plain, timedOut: false }, input);
  const sub = mk(path.join(WS, 'repo-f', 'sub')); mk(path.join(WS, 'repo-f', '.git'));
  assert.equal((await resolveProjectDirName(sub, opts())).name, legacy(sub));
  const wt = mk(path.join(WS, 'wt-g')); fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(WS, 'repo-f', '.git', 'worktrees', 'wt-g')}\n`);
  assert.equal((await resolveProjectDirName(wt, opts())).name, legacy(wt));
  assert.deepEqual(await resolveProjectDirName('/', opts()), { name: '-', canonical: '/', timedOut: false }, '根目录');
});
await check('(b) 符号链接按真实路径换算;(b2) 环境里 PWD 指向符号链接也一样(命令行不看 PWD)', async () => {
  const realB = mk(path.join(WS, 'real-b')); const link = path.join(WS, 'link-b'); fs.symlinkSync(realB, link);
  const want = { name: legacy(realB), canonical: realB, timedOut: false };
  assert.deepEqual(await resolveProjectDirName(link, opts()), want);
  const savedPwd = process.env.PWD; process.env.PWD = link;
  try { assert.deepEqual(await resolveProjectDirName(link, opts()), want, 'PWD'); } finally { process.env.PWD = savedPwd; }
  assert.notEqual(legacy(link), want.name);
});
await check('(d) 磁盘上是分解形式:输入分解或合成形式,都按合成形式换算,canonical 为合成形式(macOS)', async () => {
  if (!isMac) { console.log('       SKIP 非 macOS'); return; }
  const nfd = mk(path.join(WS, 'caf' + 'e' + ACUTE + '-d')); const nfc = path.join(WS, 'caf' + E_ACUTE + '-d');
  const want = { name: legacy(WS) + '-caf--d', canonical: nfc, timedOut: false };
  assert.deepEqual(await resolveProjectDirName(nfd, opts()), want, '分解形式输入');
  assert.deepEqual(await resolveProjectDirName(nfc, opts()), want, '合成形式输入');
  assert.equal(legacy(nfd), legacy(WS) + '-cafe--d');
});
await check('(e) 大小写与磁盘不同(不分大小写的盘):按磁盘写法换算与给出 canonical', async () => {
  if (!caseInsensitiveDisk) { console.log('       SKIP 临时目录所在的盘区分大小写'); return; }
  const disk = mk(path.join(WS, 'plain-e'));
  assert.deepEqual(await resolveProjectDirName(path.join(WS, 'PLAIN-E'), opts()), { name: legacy(disk), canonical: disk, timedOut: false });
});
await check('磁盘拼写:projects 下已有只差大小写的目录时用它的拼写;它是指向别处的符号链接、projects 目录不存在时用算出的名字', async () => {
  const ws = mk(path.join(WS, 'spell-x'));
  if (caseInsensitiveDisk) {
    const upper = legacy(ws).replace('-spell-x', '-SPELL-X'); mk(path.join(PROJECTS, upper));
    assert.equal((await resolveProjectDirName(ws, opts())).name, upper, '只差大小写的旧目录');
    const ws2 = mk(path.join(WS, 'spell-y')); const other = mk(path.join(TMP, 'elsewhere', legacy(ws2)));
    fs.symlinkSync(other, path.join(PROJECTS, legacy(ws2).replace('-spell-y', '-SPELL-Y')));
    assert.equal((await resolveProjectDirName(ws2, opts())).name, legacy(ws2), '符号链接指向 projects 以外(R6)');
  }
  assert.equal((await resolveProjectDirName(ws, opts({ projectsDir: path.join(TMP, 'no-such-projects') }))).name, legacy(ws));
});
await check('取真实路径:出错按原路径;超时 timedOut、按原路径换算、不缓存(下一次重取);非字符串 / 相对路径 / 空串不取真实路径、按旧规则', async () => {
  const p = path.join(WS, 'eio');
  assert.deepEqual(await resolveProjectDirName(p, opts({ realpathOf: async () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); } })), { name: legacy(p), canonical: p, timedOut: false });
  const t0 = Date.now();
  const stuck = () => new Promise(() => {});
  assert.deepEqual(await resolveProjectDirName(p + '/', opts({ realpathOf: stuck, timeoutMs: 60 })), { name: legacy(p), canonical: p, timedOut: true });
  assert.ok(Date.now() - t0 < 1000);
  const ok = mk(path.join(WS, 'retry'));
  assert.equal((await resolveProjectDirName(ok, opts({ realpathOf: stuck, timeoutMs: 30 }))).timedOut, true);
  assert.deepEqual(await resolveProjectDirName(ok, opts()), { name: legacy(ok), canonical: ok, timedOut: false }, '超时之后重取');
  const s = spy();
  for (const [input, name] of [['', ''], ['.', '-'], ['rel/dir', 'rel-dir'], ['a,b', 'a-b'], [123, '123'], [undefined, ''], [null, '']]) {
    assert.deepEqual(await resolveProjectDirName(input, opts({ realpathOf: s })), { name, canonical: String(input ?? ''), timedOut: false }, String(input));
  }
  assert.equal(s.calls.length, 0);
});

console.log('[② 会话归属判据 sameDirectoryPath:不转小写;出错 / 超时用原串;同一调用内按路径缓存]');
await check('区分大小写的卷上 /V/Proj 与 /V/proj 是两个目录(注入 realpath):不算同一个;符号链接、分解 / 合成形式算同一个', async () => {
  const asIs = async (p) => p;
  for (const platform of ['darwin', 'linux']) assert.equal(await sameDirectoryPath('/V/Proj', '/V/proj', { platform, realpathOf: asIs }), false, platform);
  const realB = path.join(WS, 'real-b');
  assert.equal(await sameDirectoryPath(path.join(WS, 'link-b'), realB), true, '符号链接');
  if (isMac) assert.equal(await sameDirectoryPath(path.join(WS, 'caf' + 'e' + ACUTE + '-d'), path.join(WS, 'caf' + E_ACUTE + '-d')), true, 'NFD / NFC');
  if (caseInsensitiveDisk) assert.equal(await sameDirectoryPath(path.join(WS, 'PLAIN-E'), path.join(WS, 'plain-e')), true, '不分大小写的盘上同一个目录');
  assert.equal(await sameDirectoryPath(path.join(WS, 'gone-1'), path.join(WS, 'gone-2')), false, '都不存在:按原串比');
  const sameName = [mk(path.join(WS, '甲乙')), mk(path.join(WS, '丙丁'))];
  assert.equal(legacy(sameName[0]), legacy(sameName[1]));
  assert.equal(await sameDirectoryPath(sameName[0], sameName[1]), false, '撞名的两个真实目录');
});
await check('字符串相同不取真实路径;空值 false;超时用原串;同一个 cache 里同一路径只取一次', async () => {
  const s = spy();
  assert.equal(await sameDirectoryPath('/x/y', '/x/y', { realpathOf: s }), true);
  assert.equal(await sameDirectoryPath('', '/x/y', { realpathOf: s }), false);
  assert.equal(await sameDirectoryPath(null, '/x/y', { realpathOf: s }), false);
  assert.equal(s.calls.length, 0);
  assert.equal(await sameDirectoryPath('/a', '/b', { realpathOf: () => new Promise(() => {}), timeoutMs: 30 }), false);
  let n = 0; const counted = async (p) => { n += 1; return p.toLowerCase(); };
  const cache = new Map();
  assert.equal(await sameDirectoryPath('/R/A', '/r/a', { realpathOf: counted, cache }), true);
  assert.equal(await sameDirectoryPath('/R/a', '/r/a', { realpathOf: counted, cache }), true);
  assert.equal(n, 3, '/r/a 只取一次');
});

console.log('[③④ 文件浏览放行 isKnownClaudeWorkspace:只认完整同名;第 200 字符后的构造碰撞(已知局限);Linux 区分大小写]');
const P_ROOT = path.join(TMP, 'gate');
const projectsWith = (names) => { const d = fs.mkdtempSync(path.join(TMP, 'proj-')); for (const n of names) mk(path.join(d, n)); return d; };
await check('③ 第 200 个字符之后 Aa 换成 BB:两条路径目录名相同(钉住已知局限);其中一条是工作区时另一条放行;别的后缀不放行', async () => {
  const head = '/r219-collide/' + 'x'.repeat(200) + '/';
  const [p1, p2, p3] = [head + 'Aa-tail', head + 'BB-tail', head + 'Ab-tail'];
  for (const platform of ['darwin', 'linux']) assert.equal(projectDirNameOf(p1, platform), projectDirNameOf(p2, platform), platform);
  assert.notEqual(projectDirNameOf(p1), projectDirNameOf(p3));
  const d = projectsWith([projectDirNameOf(p1)]);
  assert.equal(isKnownClaudeWorkspaceWith({ projectsDir: d }, p2 + '/f.txt'), true, '构造碰撞放行(已知局限)');
  assert.equal(isKnownClaudeWorkspaceWith({ projectsDir: d }, p3 + '/f.txt'), false);
});
await check('超长:完整截断名放行;只有不截断的旧长名、只有前 200 字符的目录都不放行;根目录 - 不放行整盘', async () => {
  // 旧版不截断长名要能建出来:单个文件名不超过 255 字节,取换算后 230 字符。
  const long = path.join(P_ROOT, 'y'.repeat(230 - legacy(P_ROOT).length - 1));
  assert.equal(legacy(long).length, 230);
  assert.equal(isKnownClaudeWorkspaceWith({ projectsDir: projectsWith([projectDirNameOf(long)]) }, path.join(long, 'src', 'a.js')), true);
  assert.equal(isKnownClaudeWorkspaceWith({ projectsDir: projectsWith([legacy(long)]) }, long), false, '旧版不截断长名');
  assert.equal(isKnownClaudeWorkspaceWith({ projectsDir: projectsWith([legacy(long).slice(0, 200)]) }, long), false, '前缀');
  assert.equal(isKnownClaudeWorkspaceWith({ projectsDir: projectsWith(['-']) }, '/etc', '/etc/hosts'), false, '根目录');
  if (isMac) {
    const nfd = '/r219-gate/caf' + 'e' + ACUTE;
    assert.equal(isKnownClaudeWorkspaceWith({ projectsDir: projectsWith([legacy(nfd)]) }, nfd), false, '旧版分解形式名');
    assert.equal(isKnownClaudeWorkspaceWith({ projectsDir: projectsWith(['-r219-gate-caf-']) }, nfd), true, '合成形式名');
  }
});
await check('④ 只差大小写的目录名:Linux 不放行,macOS / Windows 放行;sameProjectDirName 同口径', async () => {
  const d = projectsWith(['-srv-proj-l']);
  assert.equal(isKnownClaudeWorkspaceWith({ platform: 'linux', projectsDir: d }, '/srv/Proj-L/a'), false);
  assert.equal(isKnownClaudeWorkspaceWith({ platform: 'linux', projectsDir: d }, '/srv/proj-l/a'), true);
  assert.equal(isKnownClaudeWorkspaceWith({ platform: 'darwin', projectsDir: d }, '/srv/Proj-L/a'), true);
  assert.equal(sameProjectDirName('-a-B', '-a-b', 'linux'), false);
  for (const platform of ['darwin', 'win32']) assert.equal(sameProjectDirName('-a-B', '-a-b', platform), true, platform);
  assert.equal(sameProjectDirName('', '', 'darwin'), false);
  assert.equal(sameProjectDirName(undefined, '-a', 'darwin'), false);
});

console.log('[⑥ 平台注入 win32:各函数与改前逐字相同]');
// 改前的 isKnownClaudeWorkspace(d13d5f14a),路径模块按平台取。
function oldIsKnown(projectsDir, pathModule, ...paths) {
  let hashesLower;
  try { hashesLower = new Set(fs.readdirSync(projectsDir).map((n) => n.toLowerCase())); } catch { return false; }
  for (const p of paths) {
    if (typeof p !== 'string' || !p) continue;
    let cur = pathModule.resolve(p);
    for (;;) { const parent = pathModule.dirname(cur); if (parent === cur) break; if (hashesLower.has(cur.replace(/[^A-Za-z0-9]/g, '-').toLowerCase())) return true; cur = parent; }
  }
  return false;
}
const winLong = 'D:\\' + 'w'.repeat(220); // 换算后 223 字符:超过 200、又能作为单个文件名建出来
const winInputs = ['C:\\Users\\a\\proj', 'c:\\users\\A\\Proj\\', winLong, 'C:\\caf' + 'e' + ACUTE, 'C:\\', '\\\\srv\\share\\x', 'rel\\dir', ''];
await check('projectDirNameOf / resolveProjectDirName:只做替换、不截断、不取真实路径、canonical 为原串', async () => {
  const s = spy();
  for (const x of winInputs) {
    assert.equal(projectDirNameOf(x, 'win32'), legacy(x), x);
    assert.deepEqual(await resolveProjectDirName(x, opts({ platform: 'win32', realpathOf: s })), { name: legacy(x), canonical: x, timedOut: false }, x);
  }
  assert.equal(s.calls.length, 0);
  assert.equal(projectDirNameOf(winLong, 'win32').length, 223);
});
await check('sameDirectoryPath 只按字符串比、sameProjectDirName 不分大小写', async () => {
  const s = spy();
  assert.equal(await sameDirectoryPath('C:\\a\\b', 'c:\\A\\b', { platform: 'win32', realpathOf: s }), false);
  assert.equal(await sameDirectoryPath('C:\\a\\b', 'C:\\a\\b', { platform: 'win32', realpathOf: s }), true);
  assert.equal(s.calls.length, 0);
  assert.equal(sameProjectDirName('C--Users-a', 'c--users-A', 'win32'), true);
});
await check('isKnownClaudeWorkspace:win32 下与改前逐字相同;macOS 上普通路径也相同', async () => {
  const d = projectsWith(['C--Users-a-proj', legacy(winLong), 'c--mixed-CASE', '-', 'D-']);
  const cases = [['C:\\Users\\a\\proj\\src\\x.js'], [winLong + '\\f'], ['C:\\MIXED\\case\\y'], ['C:\\other'], ['C:\\'], ['D:\\'], ['C:\\other', 'C:\\Users\\a\\proj'], [''], [123]];
  for (const args of cases) assert.equal(isKnownClaudeWorkspaceWith({ platform: 'win32', projectsDir: d }, ...args), oldIsKnown(d, path.win32, ...args), JSON.stringify(args));
  const dm = projectsWith([legacy(path.join(P_ROOT, 'proj')), '-']);
  for (const args of [[path.join(P_ROOT, 'proj', 'a')], [path.join(P_ROOT, 'PROJ')], [path.join(P_ROOT, 'other')], ['/etc'], ['/']]) {
    assert.equal(isKnownClaudeWorkspaceWith({ platform: 'darwin', projectsDir: dm }, ...args), oldIsKnown(dm, path.posix, ...args), JSON.stringify(args));
  }
});

fs.rmSync(TMP, { recursive: true, force: true });
const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
