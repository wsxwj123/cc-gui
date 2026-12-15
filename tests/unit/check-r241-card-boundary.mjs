#!/usr/bin/env node
// r241 T2:卡片类型按真实越界判断(R225-1)、非原生三档窄判据强制确认、「规划」档 PowerShell 弹卡、危险判断换 isDangerousCommand。
// 覆盖 permission-rules.js 的 isPathInsideDirs 与 chat.js 的 makeCanUseTool / autoDecide(假会话槽 + 真 permissions 路由)。
// node tests/unit/check-r241-card-boundary.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, realpathSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const fakeHome = mkdtempSync(join(tmpdir(), 'cgui-r241-cb-home-'));
const realHome = process.env.HOME;
const realProfile = process.env.USERPROFILE;
mkdirSync(join(fakeHome, '.claude', 'gui'), { recursive: true });
process.env.HOME = fakeHome;
process.env.USERPROFILE = fakeHome;

const rules = await import(join(root, 'server/utils/permission-rules.js'));
const chat = await import(join(root, 'server/routes/chat.js'));
const permMod = await import(join(root, 'server/routes/permissions.js'));
const { default: express } = await import('express');
const app = express();
app.use(express.json());
app.use('/api', permMod.default);
const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const API = `http://127.0.0.1:${server.address().port}/api`;
const pendingList = async () => (await (await fetch(`${API}/permissions/pending`)).json()).items;
const respond = async (item, body) => {
  const r = await fetch(`${API}/permissions/respond/${item.id}`, { method: 'POST', headers: { 'content-type': 'application/json', 'X-CGUI-Nonce': item.nonce }, body: JSON.stringify(body) });
  return { status: r.status };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitItem = async (sid) => { for (let i = 0; i < 200; i += 1) { const it = (await pendingList()).find((x) => x.sessionId === sid); if (it) return it; await sleep(20); } return null; };
let failed = 0;
const check = async (name, fn) => {
  try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { failed += 1; console.log(`  ✗ ${name}\n      ${String(e.message).split('\n')[0]}`); }
};
const realWarn = console.warn;
console.warn = () => {};

// 工作区、额外目录、工作区外目录与指向工作区外的链接(系统临时目录在 macOS 上本身经过软链接 /var → /private/var)
const base = mkdtempSync(join(tmpdir(), 'cgui-r241-cb-'));
const ws = join(base, 'ws'); const extra = join(base, 'extra'); const out = join(base, 'out'); const ws2 = join(base, 'ws2');
for (const d of [ws, extra, out, ws2, join(ws, 'sub')]) mkdirSync(d, { recursive: true });
symlinkSync(out, join(ws, 'lnk'));
const B = (command) => ({ command, description: 'r241' });
const rulesOf = (dirs) => ({ listPermissionRules: async () => ({ state: { originalCwd: ws, workspaceDirectories: dirs.map((p) => ({ path: p, source: 'session' })), rules: [], managedOnly: false } }) });
let seq = 0;
const mkSlot = (guiMode, query = rulesOf([])) => ({ guiMode, sessionId: `sid-r241-cb-${++seq}`, cwd: ws, query, listeners: new Set(), earlyLines: [], exitCode: null });
const askOnce = async (slot, toolName, input, opts) => {
  const p = chat.makeCanUseTool(slot)(toolName, input, { toolUseID: `tu-${seq}`, ...opts });
  const item = await waitItem(slot.sessionId);
  return { p, item };
};

await check('isPathInsideDirs:.. 解析、按分隔符边界(/ws 不含 /ws2)、链接按真实路径、相对路径按 cwd、推不出按 false', () => {
  const f = rules.isPathInsideDirs;
  assert.equal(f(join(ws, 'a', '..', 'f.txt'), [ws]), true);
  assert.equal(f(join(ws, '..', 'out', 'o.txt'), [ws]), false);
  assert.equal(f(join(ws2, 'x.txt'), [ws]), false, '前缀相同的兄弟目录不算');
  assert.equal(f(ws, [ws]), true, '目录本身算');
  assert.equal(f(join(ws, 'lnk', 'l2.txt'), [ws]), false, '经链接指向工作区外');
  assert.equal(f(join(ws, 'lnk', 'l2.txt'), [ws, out]), true);
  assert.equal(f('f.txt', [ws], { cwd: ws }), true);
  assert.equal(f('../out/o3.txt', [ws], { cwd: ws }), false);
  assert.equal(f(join(realpathSync(ws), 'f.txt'), [ws]), true, '目录写的是经软链接的路径、路径是真实路径');
  assert.equal(f('f.txt', [ws]), false, '相对路径没有 cwd');
  assert.equal(f(join(ws, 'f.txt'), ['relative/dir', null, '']), false);
  assert.equal(f('', [ws]), false);
  assert.equal(f(join(ws, 'f.txt'), null), false);
});

await check('isPathInsideDirs:macOS / Windows 忽略大小写;Windows 盘符与 UNC', () => {
  const f = rules.isPathInsideDirs;
  const noFs = { realpathSync: () => { throw new Error('ENOENT'); } };
  assert.equal(f('/WS/A.txt', ['/ws'], { fsApi: noFs, platform: 'darwin' }), true);
  assert.equal(f('/WS/A.txt', ['/ws'], { fsApi: noFs, platform: 'linux' }), false);
  const w = { pathApi: path.win32, fsApi: noFs, platform: 'win32' };
  assert.equal(f('C:\\Proj\\a.txt', ['c:\\proj'], w), true);
  assert.equal(f('C:\\Proj2\\a.txt', ['c:\\proj'], w), false);
  assert.equal(f('D:\\proj\\a.txt', ['C:\\proj'], w), false, '不同盘符');
  assert.equal(f('..\\out\\a.txt', ['C:\\proj'], { ...w, cwd: 'C:\\proj' }), false);
  assert.equal(f('\\\\srv\\share\\ws\\a.txt', ['\\\\SRV\\share\\ws'], w), true);
  assert.equal(f('\\\\srv\\share\\ws2\\a.txt', ['\\\\srv\\share\\ws'], w), false);
});

await check('逐步确认 + mkdir(blockedPath 在工作区内):带样式标记、仍带 blockedPath、没有「始终允许」与「授权此目录」;应答带 always 也不写规则', async () => {
  const slot = mkSlot('default');
  const { p, item } = await askOnce(slot, 'Bash', B('mkdir d1'), { blockedPath: join(ws, 'd1'), suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'mkdir:*' }], behavior: 'allow', destination: 'localSettings' }] });
  assert.equal(item.insideWorkspace, true);
  assert.equal(item.blockedPath, join(ws, 'd1'));
  assert.equal(item.noAlways, true);
  assert.equal(item.alwaysRules, undefined);
  assert.equal(item.authDirs, undefined);
  assert.equal(item.forcedConfirm, undefined, 'mkdir 不是窄判据命中');
  assert.equal((await respond(item, { decision: 'allow', always: true, authorizeDir: 'session' })).status, 200);
  const outcome = await p;
  assert.equal(outcome.behavior, 'allow');
  assert.equal(outcome.updatedPermissions, undefined);
});

await check('逐步确认 + rm(blockedPath 在工作区内):样式标记 + 强制确认;不带 userConfirmed 的应答 409', async () => {
  const slot = mkSlot('default');
  const { p, item } = await askOnce(slot, 'Bash', B('rm f.txt'), { blockedPath: join(ws, 'f.txt') });
  assert.equal(item.insideWorkspace, true);
  assert.equal(item.forcedConfirm, true);
  assert.equal(item.noAlways, true);
  assert.equal((await respond(item, { decision: 'allow' })).status, 409);
  assert.equal((await respond(item, { decision: 'deny', userConfirmed: true })).status, 200);
  assert.equal((await p).message, '用户拒绝执行该命令');
});

await check('blockedPath 在工作区外 / 经链接到外部:不带样式标记,有「授权此目录」的目录;本会话授权过的目录与额外目录算工作区内', async () => {
  for (const bp of [join(out, 'o.txt'), join(ws, 'lnk', 'l2.txt'), join(ws2, 'c.txt')]) {
    const slot = mkSlot('default');
    const { item } = await askOnce(slot, 'Bash', B(`touch ${bp}`), { blockedPath: bp });
    assert.equal(item.insideWorkspace, undefined, bp);
    assert.ok(Array.isArray(item.authDirs) && item.authDirs.length === 1, bp);
    assert.equal((await respond(item, { decision: 'deny', userConfirmed: true })).status, 200);
  }
  const slot = mkSlot('default', rulesOf([extra, out]));
  const { item } = await askOnce(slot, 'Bash', B(`rm ${join(out, 'x.txt')}`), { blockedPath: join(out, 'x.txt') });
  assert.equal(item.insideWorkspace, true, '本会话授权过的目录');
  assert.equal(item.forcedConfirm, true);
  assert.equal((await respond(item, { decision: 'deny', userConfirmed: true })).status, 200);
});

await check('读目录集合出错、不支持、超过 2 秒:按越界(不带样式标记)', async () => {
  const bad = [{ listPermissionRules: async () => { throw new Error('unsupported subtype'); } }, {}, null, { listPermissionRules: () => new Promise(() => {}) }];
  for (const q of bad) {
    const slot = mkSlot('default', q);
    const t0 = Date.now();
    const { item } = await askOnce(slot, 'Bash', B('mkdir d2'), { blockedPath: join(ws, 'd2') });
    assert.equal(item.insideWorkspace, undefined);
    assert.ok(Array.isArray(item.authDirs));
    assert.ok(Date.now() - t0 < 4000, '限时 2 秒');
    assert.equal((await respond(item, { decision: 'deny', userConfirmed: true })).status, 200);
  }
});

await check('写文件、读文件越界(decisionReasonType=workingDir,不带 blockedPath):所有档位取路径当越界路径,不问目录集合', async () => {
  let asked = 0;
  const q = { listPermissionRules: async () => { asked += 1; return { state: { originalCwd: '/', workspaceDirectories: [] } }; } };
  const fa = join(out, 'a.txt');
  const s1 = mkSlot('default', q);
  const w = await askOnce(s1, 'Write', { file_path: fa, content: 'A' }, { decisionReasonType: 'workingDir' });
  assert.equal(w.item.blockedPath, fa);
  assert.equal(w.item.insideWorkspace, undefined);
  assert.equal(w.item.noAlways, true);
  assert.equal((await respond(w.item, { decision: 'allow', userConfirmed: true, authorizeDir: 'session' })).status, 200);
  const wOut = await w.p;
  assert.deepEqual(wOut.updatedPermissions, [{ type: 'addDirectories', directories: [realpathSync(out)], destination: 'session' }]);
  const s2 = mkSlot('plan', q);
  const r = await askOnce(s2, 'Read', { file_path: join(out, 'secret.txt') }, { decisionReasonType: 'workingDir' });
  assert.ok(r.item, '规划档读工作区外文件应弹卡(原来直接放行)');
  assert.equal(r.item.blockedPath, join(out, 'secret.txt'));
  assert.equal((await respond(r.item, { decision: 'deny', userConfirmed: true })).status, 200);
  assert.equal((await r.p).behavior, 'deny');
  const s3 = mkSlot('plan', q);
  const g = await askOnce(s3, 'Grep', { pattern: 'x', path: out }, { decisionReasonType: 'workingDir' });
  assert.equal(g.item.blockedPath, out, 'Grep / Glob 的 path 字段');
  assert.equal((await respond(g.item, { decision: 'deny', userConfirmed: true })).status, 200);
  assert.equal(asked, 0);
});

await check('非原生三档窄判据:cd sub && rm(不报路径)强制确认、没有「始终允许」;curl 不受影响;第三方「自动」档同样强制确认', async () => {
  for (const mode of ['default', 'plan', 'auto']) {
    const slot = mkSlot(mode);
    const { p, item } = await askOnce(slot, 'Bash', B('cd sub && rm f.txt'), { decisionReasonType: 'subcommandResults' });
    assert.equal(item.forcedConfirm, true, mode);
    assert.equal(item.noAlways, true, mode);
    assert.equal((await respond(item, { decision: 'allow' })).status, 409, mode);
    assert.equal((await respond(item, { decision: 'allow', userConfirmed: true })).status, 200, mode);
    assert.equal((await p).behavior, 'allow');
  }
  const tp = { ...mkSlot('auto'), thirdPartyProvider: true };
  const t = await askOnce(tp, 'PowerShell', B('Remove-Item a.txt'), {});
  assert.equal(t.item.forcedConfirm, true);
  assert.equal(t.item.mustPrompt, true);
  assert.equal((await respond(t.item, { decision: 'deny', userConfirmed: true })).status, 200);
  const slot = mkSlot('default');
  const c = await askOnce(slot, 'Bash', B('curl -s http://127.0.0.1:9/x'), {});
  assert.equal(c.item.forcedConfirm, undefined);
  assert.deepEqual(c.item.alwaysRules, ['Bash(curl -s http://127.0.0.1:9/x)']);
  assert.equal((await respond(c.item, { decision: 'deny' })).status, 200);
});

await check('「规划」档 PowerShell:autoDecide 弹卡(原来放行),卡上没有「始终允许」,拒绝原因同 Bash', async () => {
  assert.equal(chat.autoDecide('plan', 'PowerShell', B('Get-ChildItem'), null), null);
  assert.equal(chat.autoDecide('plan', 'Bash', B('ls'), null), null);
  assert.deepEqual(chat.autoDecide('plan', 'Read', { file_path: join(ws, 'a') }, null), { decision: 'allow' });
  assert.equal(chat.autoDecide('plan', 'Read', { file_path: join(out, 'a') }, join(out, 'a')), null);
  assert.equal(chat.autoDecide('acceptEdits', 'PowerShell', B('Remove-Item a'), null), null);
  const slot = mkSlot('plan');
  const { p, item } = await askOnce(slot, 'PowerShell', B('Get-ChildItem'), {});
  assert.equal(item.noAlways, true);
  assert.equal(item.forcedConfirm, undefined);
  assert.equal((await respond(item, { decision: 'deny', userConfirmed: true })).status, 200);
  assert.equal((await p).message, '规划模式下该命令被拒绝');
});

await check('「接受编辑」档标准提交写法(正文含 rm -rf):不强制确认,有「始终允许」,选它回传命令行建议的规则', async () => {
  const cmd = `git commit -m "$(cat <<'EOF'\nchore: clean\n\ncleanup note: do not run rm -rf build here\nEOF\n)"`;
  const slot = mkSlot('acceptEdits');
  const sug = [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'git commit:*' }], behavior: 'allow', destination: 'localSettings' }];
  const { p, item } = await askOnce(slot, 'Bash', B(cmd), { suggestions: sug });
  assert.equal(item.forcedConfirm, undefined);
  assert.equal(item.noAlways, undefined);
  assert.deepEqual(item.alwaysRules, ['Bash(git commit:*)']);
  assert.equal((await respond(item, { decision: 'allow', always: true })).status, 200);
  assert.deepEqual((await p).updatedPermissions, [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'git commit:*' }], behavior: 'allow', destination: 'userSettings' }]);
  const slot2 = mkSlot('acceptEdits');
  const u = await askOnce(slot2, 'Bash', B(cmd.replace("<<'EOF'", '<<EOF')), { suggestions: sug });
  assert.equal(u.item.forcedConfirm, true, '结束词不带引号照旧强制确认');
  assert.equal((await respond(u.item, { decision: 'deny', userConfirmed: true })).status, 200);
});

await check('源码锚:第三方「自动」档执行前检查的危险判断对原文判;chat.js 不再有只认 Bash 的 isDangerousBash', () => {
  const src = readFileSync(join(root, 'server/routes/chat.js'), 'utf8');
  assert.match(src, /dangerous: isDangerousCommand\(toolName, input\?\.tool_input, \{ original: true \}\)/);
  assert.ok(!/\bisDangerousBash\(/.test(src));
});

console.warn = realWarn;
server.close();
rmSync(base, { recursive: true, force: true });
process.env.HOME = realHome;
if (realProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = realProfile;
rmSync(fakeHome, { recursive: true, force: true });
if (failed) { console.log(`check-r241-card-boundary: ${failed} 项失败`); process.exit(1); }
console.log('check-r241-card-boundary: 全部通过');
process.exit(0);
