// check-r243-path-gate:路径门禁 checkWorkspacePath / checkFileInsideDir / isWindowsNetworkPath / 按卷熔断(r243 方案三、T1)。
// node tests/unit/check-r243-path-gate.mjs
// ① 本机真实链接(夹具建在系统临时目录的物理路径下,家目录与 projects 目录一律注入,不读真实 ~/.claude);
// ② 注入 win32:网络形态在任何文件系统调用之前被拒;③ 各错误码;④ 用命名管道模拟卡住的路径验证超时与按卷熔断(行为清单 10);
// ⑤ 拼出的文件再查一次。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const {
  checkWorkspacePath, checkFileInsideDir, isWindowsNetworkPath, stripWin32LongPrefix, shouldFollowListedLink, volumeKeyOf,
  isVolumeStuck, workspaceDirPresent, projectDirNameOf, PATH_GATE_MESSAGES: M, canonicalCwd, canonicalCwdWithin,
} = await import('../../server/utils/safe-path.js');

const results = [];
async function check(name, fn) {
  try { await fn(); results.push(true); console.log(`  ok  ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 4).join('\n       ')}`); }
}
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r243-gate-')));
const H = path.join(TMP, 'home');
const PROJECTS = path.join(H, '.claude', 'projects');
const O = path.join(TMP, 'outside');
const W = path.join(TMP, 'ws');
const W2 = path.join(TMP, 'w2');
const R = path.join(TMP, 'r-link');
const mk = (p) => { fs.mkdirSync(p, { recursive: true }); return p; };
const register = (p) => mk(path.join(PROJECTS, projectDirNameOf(p)));
// 按链接路径登记(审计后定案第 2 条要求完整路径与登记记录一致):登记目录里写一条会话记录(旧版形态)或 .cgui-meta.json(添加工作区)。
const registerWithSession = (p, cwd = p) => {
  const d = register(p);
  fs.writeFileSync(path.join(d, 'a.jsonl'), `${JSON.stringify({ type: 'summary', summary: 's' })}\n${JSON.stringify({ type: 'user', cwd, sessionId: 's' })}\n`);
  return d;
};
// addedAt 同添加工作区写入的毫秒时间戳(复审后定案第 1 条:链接本身须不晚于它创建)。
const registerWithSidecar = (p, cwd = p, addedAt = Date.now()) => {
  const d = register(p);
  fs.writeFileSync(path.join(d, '.cgui-meta.json'), JSON.stringify({ cwd, addedAt }));
  return d;
};
mk(PROJECTS); mk(path.join(O, 'dc')); fs.writeFileSync(path.join(O, 't.md'), 'orig');
mk(path.join(H, 'sub')); fs.symlinkSync(O, path.join(H, 'lnk')); fs.symlinkSync('loop', path.join(H, 'loop'));
mk(path.join(W, 'sub')); fs.symlinkSync(O, path.join(W, 'lnk')); registerWithSession(W);
mk(path.join(W2, 'sub')); fs.symlinkSync(W2, R); registerWithSession(R);
const g = (p, extra = {}) => checkWorkspacePath(p, { home: H, projectsDir: PROJECTS, ...extra });
const denied = (r, status, code, message) => {
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.status, status, JSON.stringify(r));
  assert.equal(r.code, code, JSON.stringify(r));
  if (message !== undefined) assert.equal(r.message, message);
  assert.ok(!r.message.includes(TMP), '文案不带路径');
};

console.log('[① 本机真实链接]');
await check('家目录内普通子目录放行,real = lexical', async () => {
  const r = await g(path.join(H, 'sub'));
  assert.deepEqual(r, { ok: true, real: path.join(H, 'sub'), lexical: path.join(H, 'sub') });
});
await check('家目录内指向家目录外的链接:403 链接越界;legacy 400 <label> outside $HOME', async () => {
  denied(await g(path.join(H, 'lnk')), 403, 'LINK_OUTSIDE', M.link);
  denied(await g(path.join(H, 'lnk'), { legacy: true, label: 'cwd' }), 400, 'LINK_OUTSIDE', 'cwd outside $HOME');
});
await check('已登记工作区 W 与 W/sub 放行;W/lnk 403 链接越界;未登记的 O 403 越界', async () => {
  assert.equal((await g(W)).ok, true);
  assert.equal((await g(path.join(W, 'sub'))).ok, true);
  denied(await g(path.join(W, 'lnk')), 403, 'LINK_OUTSIDE', M.link);
  denied(await g(O), 403, 'OUTSIDE', M.outside);
});
await check('登记家目录后 H/lnk 仍 403 链接越界', async () => {
  const d = register(H);
  try { denied(await g(path.join(H, 'lnk')), 403, 'LINK_OUTSIDE', M.link); } finally { fs.rmdirSync(d); }
});
await check('按链接路径登记的工作区 R → W2:R 与 R/sub 放行,real 是 W2 下的路径', async () => {
  assert.deepEqual(await g(R), { ok: true, real: W2, lexical: R });
  assert.deepEqual(await g(path.join(R, 'sub')), { ok: true, real: path.join(W2, 'sub'), lexical: path.join(R, 'sub') });
});
// ── 审计重要 1 / 定案第 2 条:字面路径的已登记上级须本身是链接、完整路径与登记记录一致、真实路径不是根且不涉及家目录与 projects ──
await check('撞名链接(与已登记子包 mono/packages/app 同目录名的 mono/packages_app):指向根、/Users、家目录外的普通目录都 403', async () => {
  const MONO = mk(path.join(TMP, 'mono')); register(MONO);
  const APP = mk(path.join(MONO, 'packages', 'app')); registerWithSession(APP);
  const L = path.join(MONO, 'packages_app');
  assert.equal(projectDirNameOf(L), projectDirNameOf(APP), '夹具自检:撞名');
  const OTHER = mk(path.join(TMP, 'other')); fs.writeFileSync(path.join(OTHER, 'x.txt'), 'x');
  try {
    fs.symlinkSync('/', L);
    denied(await g(path.join(L, 'etc', 'hosts')), 403, 'LINK_OUTSIDE', M.link);
    denied(await g(path.join(L, 'Users', 'Shared', 'new.txt'), { mustExist: false }), 403, 'LINK_OUTSIDE', M.link);
    if (fs.existsSync('/Users')) { fs.unlinkSync(L); fs.symlinkSync('/Users', L); denied(await g(L), 403, 'LINK_OUTSIDE', M.link); }
    fs.unlinkSync(L); fs.symlinkSync(OTHER, L);
    denied(await g(path.join(L, 'x.txt')), 403, 'LINK_OUTSIDE', M.link);
    denied(await g(path.join(L, 'new.txt'), { mustExist: false }), 403, 'LINK_OUTSIDE', M.link);
    assert.equal((await g(path.join(APP))).ok, true, '子包本身照常放行');
  } finally { fs.rmSync(L, { force: true }); }
});
await check('① 上级本身不是链接(只是它的上级是链接)不按链接根放行;链接本身按链接路径登记后放行', async () => {
  const T2 = mk(path.join(TMP, 't2', 'sub')); fs.writeFileSync(path.join(T2, 'f.txt'), 'f');
  const L2 = path.join(mk(path.join(TMP, 'm2')), 'L'); fs.symlinkSync(path.dirname(T2), L2);
  registerWithSession(path.join(L2, 'sub'));
  denied(await g(path.join(L2, 'sub', 'f.txt')), 403, 'LINK_OUTSIDE', M.link);
  registerWithSession(L2);
  assert.deepEqual(await g(path.join(L2, 'sub', 'f.txt')), { ok: true, real: path.join(T2, 'f.txt'), lexical: path.join(L2, 'sub', 'f.txt') });
});
await check('③ 按链接路径合法登记、但链接指向根或指向包含家目录与 projects 目录的上级:不放行', async () => {
  const toRoot = path.join(TMP, 'r-root'); const toTmp = path.join(TMP, 'r-tmp');
  fs.symlinkSync('/', toRoot); registerWithSession(toRoot);
  fs.symlinkSync(TMP, toTmp); registerWithSession(toTmp);
  try {
    denied(await g(path.join(toRoot, 'etc', 'hosts')), 403, 'LINK_OUTSIDE', M.link);
    denied(await g(path.join(toTmp, 'outside', 't.md')), 403, 'LINK_OUTSIDE', M.link);
  } finally { fs.unlinkSync(toRoot); fs.unlinkSync(toTmp); }
});
await check('② 按 .cgui-meta.json 登记的链接根放行(完整路径不分大小写);登记记录对不上、没有登记记录时 403', async () => {
  const W3 = mk(path.join(TMP, 'w3')); const R3 = path.join(TMP, 'r3-link'); fs.symlinkSync(W3, R3);
  const d = registerWithSidecar(R3, path.join(TMP, 'R3-LINK'));
  assert.deepEqual(await g(R3), { ok: true, real: W3, lexical: R3 });
  fs.writeFileSync(path.join(d, '.cgui-meta.json'), JSON.stringify({ cwd: path.join(TMP, 'r3_link') }));
  denied(await g(R3), 403, 'LINK_OUTSIDE', M.link);
  fs.rmSync(path.join(d, '.cgui-meta.json'));
  denied(await g(R3), 403, 'LINK_OUTSIDE', M.link);
});
await check('④ 先登记真实目录、之后换成指向家目录外目录的链接:sidecar 与会话记录两种登记都 403(读与新建);先有链接再登记放行(复审重要 1)', async () => {
  const wait = (ms) => new Promise((done) => setTimeout(done, ms));
  const OUT = mk(path.join(TMP, 'out4')); fs.writeFileSync(path.join(OUT, 's.txt'), 's');
  // 先登记真实目录:sidecar 的 addedAt 写成 1 分钟前;会话记录用 utimes 往前拨 1 分钟(macOS 上创建时间随修改时间前移),再隔 30 毫秒换成链接。
  const S1 = mk(path.join(TMP, 'swap-sidecar')); registerWithSidecar(S1, S1, Date.now() - 60_000);
  const S2 = mk(path.join(TMP, 'swap-session')); const f2 = path.join(registerWithSession(S2), 'a.jsonl');
  const past = new Date(Date.now() - 60_000); fs.utimesSync(f2, past, past);
  await wait(30);
  for (const s of [S1, S2]) { fs.rmSync(s, { recursive: true }); fs.symlinkSync(OUT, s); }
  for (const s of [S1, S2]) {
    denied(await g(path.join(s, 's.txt')), 403, 'LINK_OUTSIDE', M.link);
    denied(await g(path.join(s, 'new.txt'), { mustExist: false }), 403, 'LINK_OUTSIDE', M.link);
  }
  // 先有链接、隔 30 毫秒再登记(addedAt 取登记当时;会话文件新建):放行
  const PRE1 = path.join(TMP, 'pre-sidecar'); const PRE2 = path.join(TMP, 'pre-session');
  fs.symlinkSync(OUT, PRE1); fs.symlinkSync(OUT, PRE2);
  await wait(30);
  registerWithSidecar(PRE1); registerWithSession(PRE2);
  for (const s of [PRE1, PRE2]) {
    assert.deepEqual(await g(path.join(s, 's.txt')), { ok: true, real: path.join(OUT, 's.txt'), lexical: path.join(s, 's.txt') });
  }
});
await check('④ 按会话记录登记的取登记目录本身的创建时间:换成链接后在登记目录里新写一份开头 cwd 等于链接路径的会话,读与新建仍 403;先有链接再建登记目录放行;登记目录取不到创建时间 403、不退用 ctimeMs(开发交回后定案第 1 条)', async () => {
  const wait = (ms) => new Promise((done) => setTimeout(done, ms));
  const OUT = mk(path.join(TMP, 'out5')); fs.writeFileSync(path.join(OUT, 's.txt'), 's');
  // 先建登记目录与会话(真实目录),隔 30 毫秒换成链接,再隔 30 毫秒在登记目录里新写一份开头 cwd 等于链接路径的会话(修改时间最新的那份)
  const S3 = mk(path.join(TMP, 'swap-session-later')); const d3 = registerWithSession(S3);
  await wait(30);
  fs.rmSync(S3, { recursive: true }); fs.symlinkSync(OUT, S3);
  await wait(30);
  fs.writeFileSync(path.join(d3, 'b.jsonl'), `${JSON.stringify({ type: 'user', cwd: S3, sessionId: 'b' })}\n`);
  denied(await g(path.join(S3, 's.txt')), 403, 'LINK_OUTSIDE', M.link);
  denied(await g(path.join(S3, 'new.txt'), { mustExist: false }), 403, 'LINK_OUTSIDE', M.link);
  // 先有链接、隔 30 毫秒再建登记目录与会话:放行
  const PRE3 = path.join(TMP, 'pre-session-dir'); fs.symlinkSync(OUT, PRE3);
  await wait(30);
  const d4 = registerWithSession(PRE3);
  assert.deepEqual(await g(path.join(PRE3, 's.txt')), { ok: true, real: path.join(OUT, 's.txt'), lexical: path.join(PRE3, 's.txt') });
  // 同一份登记,注入的 lstat 让登记目录的 birthtimeMs 取不到(0、NaN、没有):403;ctimeMs 给成很晚也不退用它
  for (const birthtimeMs of [0, NaN, undefined]) {
    const lstatOf = async (p, o) => (p === d4 ? { birthtimeMs, ctimeMs: Date.now() + 1e9, isSymbolicLink: () => false } : fsp.lstat(p, o));
    denied(await g(path.join(PRE3, 's.txt'), { lstatOf }), 403, 'LINK_OUTSIDE', M.link);
  }
});
await check('② 登记记录与链接路径只差大小写或 Unicode 归一:区分大小写、区分归一的卷上冒名的兄弟链接 403;不区分的卷上是同一目录项放行(复审建议 1)', async () => {
  const P3 = mk(path.join(TMP, 'projects-cs'));
  const NFC_E = String.fromCharCode(0xe9); const ACUTE = String.fromCharCode(0x301);
  // [登记的路径, 链接路径, 链接指向]:大小写不同;NFC 登记、NFD 链接
  const pairs = [['/v/packages/app', '/v/packages/APP', '/x/t1'], [`/v/caf${NFC_E}`, `/v/cafe${ACUTE}`, '/x/t2']];
  for (const [reg] of pairs) {
    fs.writeFileSync(path.join(mk(path.join(P3, projectDirNameOf(reg, 'darwin'))), '.cgui-meta.json'), JSON.stringify({ cwd: reg, addedAt: Date.now() }));
  }
  // sensitive:区分大小写、区分归一的卷,登记的真实目录与冒名链接是两个目录项;否则两种写法指同一个链接。
  let sensitive = true;
  const key = (p) => (sensitive ? p : p.normalize('NFC').toLowerCase());
  const entryOf = (p) => {
    for (const [i, [reg, link]] of pairs.entries()) {
      if (key(p) === key(link)) return { ino: 10 + i, link: true };
      if (sensitive && p === reg) return { ino: 20 + i, link: false };
    }
    return null;
  };
  const lstatOf = async (p) => {
    const e = entryOf(p);
    if (!e) throw Object.assign(new Error('nf'), { code: 'ENOENT' });
    return { dev: 7, ino: e.ino, birthtimeMs: 1, ctimeMs: 1, isSymbolicLink: () => e.link };
  };
  const realpathOf = async (p) => {
    if (p === '/h' || p.startsWith(TMP)) return p;
    for (const [, link, target] of pairs) {
      if (key(p) === key(link)) return target;
      if (key(path.posix.dirname(p)) === key(link)) return path.posix.join(target, path.posix.basename(p));
    }
    throw Object.assign(new Error('nf'), { code: 'ENOENT' });
  };
  const opt = { platform: 'darwin', realpathOf, lstatOf, home: '/h', projectsDir: P3 };
  for (const [, link] of pairs) denied(await checkWorkspacePath(`${link}/f`, opt), 403, 'LINK_OUTSIDE', M.link);
  sensitive = false;
  for (const [, link, target] of pairs) {
    assert.deepEqual(await checkWorkspacePath(`${link}/f`, opt), { ok: true, real: `${target}/f`, lexical: `${link}/f` });
  }
});
await check('win32 注入:按字面路径登记的联接点 D:\\j → E:\\proj 放行(登记记录大小写不同);撞名联接点 D:\\a-b 指向盘符根或别的目录 403', async () => {
  const P2 = mk(path.join(TMP, 'projects-win'));
  const seed = (p, cwd) => fs.writeFileSync(path.join(mk(path.join(P2, projectDirNameOf(p, 'win32'))), 'a.jsonl'), `${JSON.stringify({ type: 'user', cwd })}\n`);
  seed('D:\\j', 'd:\\J'); seed('D:\\a\\b', 'D:\\a\\b');
  const map = new Map([['D:\\j', 'E:\\proj'], ['D:\\j\\sub', 'E:\\proj\\sub'], ['D:\\a-b', 'E:\\'], ['D:\\a-b\\x', 'E:\\x']]);
  const realpathOf = async (p) => {
    if (map.has(p)) return map.get(p);
    if (p.startsWith('C:\\Users\\me')) return p;
    throw Object.assign(new Error('nf'), { code: 'ENOENT' });
  };
  // 联接点的创建时间早于登记(会话文件此刻新建),满足第 ④ 条;目录项身份按不分大小写的卷给(D:\j 与 d:\J 是同一项,第 ② 条)。
  const ids = new Map([['d:\\j', 101], ['d:\\a-b', 102]]);
  const lstatOf = async (p) => ({
    isSymbolicLink: () => p === 'D:\\j' || p === 'D:\\a-b', birthtimeMs: 1, ctimeMs: 1, dev: 7, ino: ids.get(p.toLowerCase()) ?? 0,
  });
  const opt = { platform: 'win32', realpathOf, lstatOf, home: 'C:\\Users\\me', projectsDir: P2 };
  assert.deepEqual(await checkWorkspacePath('D:\\j\\sub', opt), { ok: true, real: 'E:\\proj\\sub', lexical: 'D:\\j\\sub' });
  denied(await checkWorkspacePath('D:\\a-b\\x', opt), 403, 'LINK_OUTSIDE', M.link);
  map.set('D:\\a-b', 'E:\\data'); map.set('D:\\a-b\\x', 'E:\\data\\x');
  denied(await checkWorkspacePath('D:\\a-b\\x', opt), 403, 'LINK_OUTSIDE', M.link);
});
await check('不合法:相对路径、空串、非字符串、含 NUL、requireCanonical 下含 .. → 400 invalid <label>', async () => {
  for (const bad of ['rel/x', '', 42, null, `${H}/a\0b`]) denied(await g(bad, { label: 'cwd' }), 400, 'INVALID', 'invalid cwd');
  denied(await g(`${H}/sub/../sub`, { requireCanonical: true }), 400, 'INVALID', 'invalid path');
  assert.equal((await g(`${H}/sub/../sub`)).ok, true, '不要求时按 path.resolve 归一');
});
await check('不存在:mustExist 404 not found;允许不存在时往上找、拼回余下各段', async () => {
  denied(await g(path.join(W, 'nope')), 404, 'NOT_FOUND', 'not found');
  assert.deepEqual(await g(path.join(R, 'new', 'x.md'), { mustExist: false }), { ok: true, real: path.join(W2, 'new', 'x.md'), lexical: path.join(R, 'new', 'x.md') });
  denied(await g(path.join(H, 'lnk', 'new.md'), { mustExist: false }), 403, 'LINK_OUTSIDE', M.link);
});
await check('自指链接 400 无法解析;允许不存在时悬空链接也 400(写入会跟着链接落到别处)', async () => {
  denied(await g(path.join(H, 'loop')), 400, 'UNRESOLVED', M.unresolved);
  fs.symlinkSync(path.join(O, 'nope.md'), path.join(W, 'dangling.md'));
  denied(await g(path.join(W, 'dangling.md'), { mustExist: false }), 400, 'UNRESOLVED', M.unresolved);
});
await check('homeOnly:已登记但在家目录外的 W 也拒(legacy 400 targetPath outside $HOME)', async () => {
  denied(await g(path.join(W, 'x.md'), { homeOnly: true, mustExist: false, legacy: true, label: 'targetPath' }), 400, 'OUTSIDE', 'targetPath outside $HOME');
  assert.equal((await g(path.join(H, 'x.md'), { homeOnly: true, mustExist: false })).ok, true);
});
await check('文件系统根的登记名(-)不放行整盘(登记目录名 - 里即使写着 cwd 为 / 也不放行家目录外路径)', async () => {
  const d = mk(path.join(PROJECTS, '-'));
  try {
    denied(await g(O), 403, 'OUTSIDE', M.outside);
    fs.writeFileSync(path.join(d, '.cgui-meta.json'), JSON.stringify({ cwd: '/', addedAt: Date.now() }));
    denied(await g(O), 403, 'OUTSIDE', M.outside);
    denied(await g(path.join(O, 't.md')), 403, 'OUTSIDE', M.outside);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

console.log('[② 注入 win32:网络形态零文件系统调用]');
const counting = (impl) => { const calls = []; const fn = async (p) => { calls.push(p); return impl(p); }; fn.calls = calls; return fn; };
await check('\\\\主机\\共享、//主机/共享、\\\\?\\UNC、\\\\.\\pipe、混合斜杠:403 网络文案,realpath / lstat 调用 0 次;legacy 400', async () => {
  const rp = counting((p) => p); const ls = counting(() => null);
  const bs = String.fromCharCode(92);
  const inputs = [`${bs}${bs}host${bs}share${bs}p`, '//host/share/p', `${bs}${bs}?${bs}UNC${bs}host${bs}share${bs}p`, `${bs}${bs}.${bs}pipe${bs}x`, `${bs}/host/share`];
  for (const p of inputs) {
    assert.equal(isWindowsNetworkPath(p, 'win32'), true, p);
    assert.equal(isWindowsNetworkPath(p, 'darwin'), false, p);
    denied(await checkWorkspacePath(p, { platform: 'win32', realpathOf: rp, lstatOf: ls, home: 'C:\\Users\\me', projectsDir: PROJECTS }), 403, 'NETWORK', M.network);
    denied(await checkWorkspacePath(p, { platform: 'win32', realpathOf: rp, lstatOf: ls, home: 'C:\\Users\\me', projectsDir: PROJECTS, legacy: true }), 400, 'NETWORK', M.network);
  }
  assert.equal(rp.calls.length + ls.calls.length, 0);
});
await check('C:\\Users\\me\\proj 放行;真实路径带 \\\\?\\ 前缀时去掉再比', async () => {
  const r1 = await checkWorkspacePath('C:\\Users\\me\\proj', { platform: 'win32', realpathOf: counting((p) => p), home: 'C:\\Users\\me', projectsDir: PROJECTS });
  assert.equal(r1.ok, true);
  const r2 = await checkWorkspacePath('c:\\users\\ME\\proj', { platform: 'win32', realpathOf: counting(() => '\\\\?\\C:\\Users\\me\\proj'), home: 'C:\\Users\\me', projectsDir: PROJECTS });
  assert.deepEqual(r2, { ok: true, real: 'C:\\Users\\me\\proj', lexical: 'c:\\users\\ME\\proj' });
  assert.equal(stripWin32LongPrefix('\\\\?\\UNC\\h\\s\\p'), '\\\\h\\s\\p');
  assert.equal(stripWin32LongPrefix('\\\\?\\D:\\x'), 'D:\\x');
});
await check('列目录子项链接:win32 下目标为网络形态不跟随,本地目标照常跟随;其余平台都跟随', async () => {
  assert.equal(shouldFollowListedLink('\\\\h\\s', 'win32'), false);
  assert.equal(shouldFollowListedLink('\\\\?\\UNC\\h\\s', 'win32'), false);
  assert.equal(shouldFollowListedLink('C:\\proj', 'win32'), true);
  assert.equal(shouldFollowListedLink('\\\\?\\C:\\proj', 'win32'), true);
  assert.equal(shouldFollowListedLink('//h/s', 'darwin'), true);
});
await check('列工作区:win32 网络形态按存在处理、不碰盘;本机不存在 false、存在 true', async () => {
  const rp = counting((p) => p);
  assert.equal(await workspaceDirPresent('\\\\h\\s\\p', { platform: 'win32', realpathOf: rp }), true);
  assert.equal(rp.calls.length, 0);
  assert.equal(await workspaceDirPresent(path.join(TMP, 'nope')), false);
  assert.equal(await workspaceDirPresent(W), true);
});

await check('canonicalCwd:win32 网络形态不取真实路径、只按字面归一(审计后定案第 1 条);其余形态照旧取', async () => {
  const orig = fs.realpathSync.native;
  const calls = [];
  fs.realpathSync.native = (p, ...rest) => { calls.push(p); return orig(p, ...rest); };
  try {
    for (const p of ['\\\\host\\share\\P\\', '//host/share/p', '\\\\?\\UNC\\host\\s', '\\\\.\\pipe\\x', '/\\host\\s']) canonicalCwd(p, 'win32');
    assert.deepEqual(calls, [], '网络形态零取真实路径');
    assert.equal(canonicalCwd('\\\\Host\\Share\\P\\', 'win32'), '\\\\host\\share\\p');
    assert.equal(canonicalCwd('//host/share/p', 'win32'), '\\\\host\\share\\p');
    canonicalCwd(W, 'darwin');
    assert.equal(calls.length, 1, '非网络形态照旧取真实路径');
  } finally { fs.realpathSync.native = orig; }
});

console.log('[③ 错误码]');
const throwing = (code) => async () => { throw Object.assign(new Error(`${code}: ${TMP}/secret`), { code }); };
await check('EACCES、ENOTDIR、ELOOP、EPERM、ENAMETOOLONG → 400 无法解析;文案不带系统错误原文', async () => {
  for (const code of ['EACCES', 'ENOTDIR', 'ELOOP', 'EPERM', 'ENAMETOOLONG']) {
    const r = await g(path.join(W, 'x'), { realpathOf: throwing(code) });
    denied(r, 400, 'UNRESOLVED', M.unresolved);
    assert.ok(!JSON.stringify(r).includes(code));
  }
});
await check('取真实路径超时 → 504 超时文案', async () => {
  const t0 = Date.now();
  denied(await g(path.join(W, 'x'), { realpathOf: () => new Promise(() => {}), timeoutMs: 150 }), 504, 'TIMEOUT', M.timeout);
  assert.ok(Date.now() - t0 < 1000);
});

console.log('[④ 命名管道模拟卡住的路径:超时与按卷熔断]');
assert.equal(volumeKeyOf('/Volumes/NAS/proj/x', 'darwin'), '/Volumes/NAS');
assert.equal(volumeKeyOf('/mnt/share/p', 'linux'), '/mnt/share');
assert.equal(volumeKeyOf('/Users/me/p', 'darwin'), null);
assert.equal(volumeKeyOf('d:\\x', 'win32'), 'D:');
const FIFOS = ['a', 'b', 'c', 'd'].map((n) => path.join(TMP, `fifo-${n}`));
for (const f of FIFOS) execFileSync('mkfifo', [f]);
// 解析桩:/Volumes/stuck/<n> 打开对应的命名管道(open 在线程池里阻塞,直到有写端),返回后原样返回该路径。
const fifoStub = () => {
  const calls = [];
  const fn = async (p) => {
    calls.push(p);
    const m = /^\/Volumes\/(stuck|other)\/([a-d])/.exec(p);
    if (!m) return p;
    const fh = await fsp.open(path.join(TMP, `fifo-${m[2]}`), 'r');
    await fh.close();
    return p;
  };
  fn.calls = calls;
  return fn;
};
// 打开写端放行阻塞中的读端;没有读端在等时(ENXIO)什么都不做。
const release = (f) => {
  try { fs.closeSync(fs.openSync(f, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK)); } catch (e) { if (e.code !== 'ENXIO') throw e; }
};
await check('同卷第 1 个超时后,其余 3 个直接 504、不发起调用;列工作区按存在处理;普通 stat 不排队;底层返回后标记清除', async () => {
  const stub = fifoStub();
  const opt = { realpathOf: stub, timeoutMs: 300, home: H, projectsDir: PROJECTS };
  denied(await checkWorkspacePath('/Volumes/stuck/a', opt), 504, 'TIMEOUT', M.timeout);
  assert.equal(isVolumeStuck('/Volumes/stuck/zz', { realpathOf: stub }), true);
  for (const n of ['b', 'c', 'd']) {
    const t0 = Date.now();
    denied(await checkWorkspacePath(`/Volumes/stuck/${n}`, opt), 504, 'TIMEOUT', M.timeout);
    assert.ok(Date.now() - t0 < 100, '熔断期间不等待');
  }
  assert.equal(await workspaceDirPresent('/Volumes/stuck/c', { realpathOf: stub }), true);
  assert.deepEqual(stub.calls, ['/Volumes/stuck/a'], '同卷只发起了一次调用');
  const t1 = Date.now(); await fsp.stat(W); assert.ok(Date.now() - t1 < 200, '普通 stat 不排队');
  release(FIFOS[0]);
  for (let i = 0; i < 50 && isVolumeStuck('/Volumes/stuck/a', { realpathOf: stub }); i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(isVolumeStuck('/Volumes/stuck/a', { realpathOf: stub }), false, '底层调用返回后清除');
});
await check('不同的卷互不熔断;同一路径在途合并(只起一次调用)', async () => {
  const stub = fifoStub();
  const opt = { realpathOf: stub, timeoutMs: 200, home: H, projectsDir: PROJECTS };
  try {
    const [x, y] = await Promise.all([checkWorkspacePath('/Volumes/other/b', opt), checkWorkspacePath('/Volumes/other/b', opt)]);
    denied(x, 504, 'TIMEOUT'); denied(y, 504, 'TIMEOUT');
    denied(await checkWorkspacePath('/Volumes/stuck2/c', opt), 403, 'OUTSIDE');
    assert.deepEqual(stub.calls.filter((p) => p.startsWith('/Volumes/')), ['/Volumes/other/b', '/Volumes/stuck2/c']);
  } finally { release(FIFOS[1]); }
});
release(FIFOS[2]); release(FIFOS[3]);

await check('列工作区的探测超时只打探测标记:同卷的门禁请求照常解析、不直接 504;门禁的标记探测照认(审计后定案第 4 条)', async () => {
  const stub = fifoStub();
  try {
    assert.equal(await workspaceDirPresent('/Volumes/stuck/c', { realpathOf: stub, timeoutMs: 100 }), true, '探测超时按存在');
    assert.equal(isVolumeStuck('/Volumes/stuck/x', { realpathOf: stub }), true, '探测标记在');
    assert.equal(isVolumeStuck('/Volumes/stuck/x', { realpathOf: stub, kind: 'gate' }), false, '门禁不认探测标记');
    denied(await checkWorkspacePath('/Volumes/stuck/zz', { realpathOf: stub, timeoutMs: 300, home: H, projectsDir: PROJECTS }), 403, 'OUTSIDE');
    assert.ok(stub.calls.includes('/Volumes/stuck/zz'), '门禁照常发起解析');
  } finally { release(FIFOS[2]); }
});
await check('canonicalCwdWithin:口径同 canonicalCwd;取真实路径限时,卡住返回 timedOut;win32 网络形态不取(审计后定案第 5 条)', async () => {
  for (const p of [`${R}/`, `  ${path.join(W, 'nope')}//  `, '/', '']) assert.deepEqual(await canonicalCwdWithin(p), { canonical: canonicalCwd(p) });
  const calls = [];
  const spy = async (p) => { calls.push(p); return p; };
  assert.deepEqual(await canonicalCwdWithin('\\\\Host\\S\\P\\', { platform: 'win32', realpathOf: spy }), { canonical: '\\\\host\\s\\p' });
  assert.deepEqual(calls, []);
  const stub = fifoStub();
  try { assert.deepEqual(await canonicalCwdWithin('/Volumes/stuck/d', { realpathOf: stub, timeoutMs: 100 }), { timedOut: true }); }
  finally { release(FIFOS[3]); }
});

console.log('[⑤ 拼出的文件再查一次]');
const W5 = mk(path.join(TMP, 'w5')); fs.writeFileSync(path.join(W5, 'AGENTS.md'), 'a'); fs.symlinkSync('AGENTS.md', path.join(W5, 'CLAUDE.md'));
const W6 = mk(path.join(TMP, 'w6')); fs.symlinkSync(path.join(O, 't.md'), path.join(W6, 'CLAUDE.md')); fs.symlinkSync(path.join(O, 'dc'), path.join(W6, '.claude'));
const HP = mk(path.join(H, 'proj')); fs.writeFileSync(path.join(H, '.zshrc'), 'z'); fs.symlinkSync(path.join(H, '.zshrc'), path.join(HP, 'CLAUDE.md'));
await check('工作区内部链接 CLAUDE.md → AGENTS.md 放行,real 指向 AGENTS.md;不存在的 CLAUDE.local.md 放行', async () => {
  assert.deepEqual(await checkFileInsideDir(path.join(W5, 'CLAUDE.md'), W5), { ok: true, real: path.join(W5, 'AGENTS.md') });
  assert.deepEqual(await checkFileInsideDir(path.join(W5, 'CLAUDE.local.md'), W5), { ok: true, real: path.join(W5, 'CLAUDE.local.md') });
});
await check('CLAUDE.md 指向外部、.claude 指向外部、CLAUDE.md 指向家目录其他文件:403 链接越界;legacy 400', async () => {
  denied(await checkFileInsideDir(path.join(W6, 'CLAUDE.md'), W6), 403, 'LINK_OUTSIDE', M.link);
  denied(await checkFileInsideDir(path.join(W6, '.claude', 'settings.json'), W6, { legacy: true }), 400, 'LINK_OUTSIDE', M.link);
  denied(await checkFileInsideDir(path.join(HP, 'CLAUDE.md'), HP), 403, 'LINK_OUTSIDE', M.link);
});
await check('悬空链接 400 无法解析', async () => {
  denied(await checkFileInsideDir(path.join(W, 'dangling.md'), W), 400, 'UNRESOLVED', M.unresolved);
});

console.log('[⑥ 权限类失败带错误类别(主会话定案第一条)]');
await check('取真实路径 EACCES / EPERM:照样 400 无法解析,另带 errorKind ACCESS_DENIED;ELOOP 等其余错误、文本像权限但错误码不是的都不带', async () => {
  const failWith = (code, message = `${code}: injected`) => async () => { throw Object.assign(new Error(message), { code }); };
  for (const code of ['EACCES', 'EPERM']) {
    for (const mustExist of [true, false]) {
      const r = await g(path.join(H, 'sub'), { realpathOf: failWith(code), mustExist });
      denied(r, 400, 'UNRESOLVED', M.unresolved);
      assert.equal(r.errorKind, 'ACCESS_DENIED', `${code} mustExist=${mustExist}`);
    }
  }
  for (const code of ['ELOOP', 'ENOTDIR', 'ENAMETOOLONG']) {
    const r = await g(path.join(H, 'sub'), { realpathOf: failWith(code) });
    denied(r, 400, 'UNRESOLVED', M.unresolved);
    assert.equal(r.errorKind, undefined, code);
  }
  assert.equal((await g(path.join(H, 'sub'), { realpathOf: failWith('ELOOP', 'permission denied') })).errorKind, undefined, '只看错误码');
  const loop = await g(path.join(H, 'loop'));
  denied(loop, 400, 'UNRESOLVED', M.unresolved);
  assert.equal(loop.errorKind, undefined, '真实自指链接(ELOOP)不带');
  assert.equal((await g(path.join(H, 'sub'))).ok, true, '放行结果不变');
  if (process.platform !== 'win32') {
    const inner = mk(path.join(H, 'locked', 'inner'));
    fs.chmodSync(path.join(H, 'locked'), 0o000);
    try {
      for (const mustExist of [true, false]) {
        for (const p of [inner, path.join(inner, 'new.md')]) {
          const r = await g(p, { mustExist });
          denied(r, 400, 'UNRESOLVED', M.unresolved);
          assert.equal(r.errorKind, 'ACCESS_DENIED', `真实上级 chmod 000:${path.basename(p)} mustExist=${mustExist}`);
        }
      }
    } finally { fs.chmodSync(path.join(H, 'locked'), 0o755); }
  }
});

console.log('[R243-2 命中登记目录名后核对登记记录的完整路径]');
await check('R243-2 中文撞名(会话记录登记):X/项目 与 X/项目/sub 放行;目录名相同的 X/机密 与 X/机密/sub 403 越界', async () => {
  const X = mk(path.join(TMP, 'x-zh'));
  const P = mk(path.join(X, '项目')); const S = mk(path.join(P, 'sub'));
  const Q = mk(path.join(X, '机密')); const QS = mk(path.join(Q, 'sub'));
  assert.equal(projectDirNameOf(P), projectDirNameOf(Q), '夹具自检:目录名碰撞');
  registerWithSession(P);
  assert.deepEqual(await g(P), { ok: true, real: P, lexical: P });
  assert.deepEqual(await g(S), { ok: true, real: S, lexical: S });
  denied(await g(Q), 403, 'OUTSIDE', M.outside);
  denied(await g(QS), 403, 'OUTSIDE', M.outside);
  denied(await g(path.join(Q, 'new.md'), { mustExist: false }), 403, 'OUTSIDE', M.outside);
});
await check('R243-2 .cgui-meta.json 登记同样核对完整路径(记录带尾斜杠仍算一致):项目放行、机密 403', async () => {
  const X2 = mk(path.join(TMP, 'x-zh2'));
  const P2 = mk(path.join(X2, '项目')); const Q2 = mk(path.join(X2, '机密'));
  assert.equal(projectDirNameOf(P2), projectDirNameOf(Q2), '夹具自检:目录名碰撞');
  const d = registerWithSidecar(P2, `${P2}${path.sep}`);
  assert.deepEqual(await g(P2), { ok: true, real: P2, lexical: P2 });
  denied(await g(Q2), 403, 'OUTSIDE', M.outside);
  fs.rmSync(path.join(d, '.cgui-meta.json'));
});
await check('R243-2 只有登记目录名、读不到完整路径(无 .cgui-meta.json 也无带 cwd 的会话记录)的家目录外目录 403', async () => {
  const N = mk(path.join(TMP, 'norec')); mk(path.join(N, 'sub'));
  register(N); // 仅建目录名,不写记录
  denied(await g(N), 403, 'OUTSIDE', M.outside);
  denied(await g(path.join(N, 'sub')), 403, 'OUTSIDE', M.outside);
});
await check('R243-2 登记记录 cwd 与真实路径不符 403;改成一致后放行;未登记的别处路径仍 403', async () => {
  const A = mk(path.join(TMP, 'rec-mismatch', 'alpha')); const B = mk(path.join(TMP, 'rec-mismatch', 'beta'));
  const d = registerWithSidecar(A, B); // 目录名按 A 建,记录却写 B
  denied(await g(A), 403, 'OUTSIDE', M.outside);
  fs.writeFileSync(path.join(d, '.cgui-meta.json'), JSON.stringify({ cwd: 'alpha', addedAt: Date.now() })); // 相对路径记录不算
  denied(await g(A), 403, 'OUTSIDE', M.outside);
  fs.writeFileSync(path.join(d, '.cgui-meta.json'), JSON.stringify({ cwd: A, addedAt: Date.now() }));
  assert.deepEqual(await g(A), { ok: true, real: A, lexical: A });
  denied(await g(B), 403, 'OUTSIDE', M.outside);
});
await check('R243-2 读登记记录超时 → 504 超时文案(fail-closed,不再按目录名直接放行)', async () => {
  const TT = mk(path.join(TMP, 'timeout-reg'));
  const d = registerWithSession(TT); // 无 sidecar:读记录要 lstatOf 取登记目录创建时间
  assert.deepEqual(await g(TT), { ok: true, real: TT, lexical: TT }, '夹具自检:正常时放行');
  // 延迟 1000ms 返回而不是永不返回:实现若漏了限时,会等到记录读出后放行(200)而断言失败,不会把整个套件挂住。
  const hang = (p, o) => (p === d ? new Promise((r) => setTimeout(() => r({ birthtimeMs: 1, ctimeMs: 1 }), 1000)) : fsp.lstat(p, o));
  denied(await g(TT, { lstatOf: hang, timeoutMs: 200 }), 504, 'TIMEOUT', M.timeout);
});

fs.rmSync(TMP, { recursive: true, force: true });
const failed = results.filter((x) => !x).length;
console.log(`\ncheck-r243-path-gate: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
