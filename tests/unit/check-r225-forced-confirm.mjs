#!/usr/bin/env node
// r225 T5:canUseTool 原生三档分支(强制确认 forcedConfirm、noAlways、decisionReasonType 进挂起记录)、应答接口对强制确认卡要求
// userConfirmed(否则 409、卡保留)、切档重裁 rejudgePendingForMode(方案 9.3)。按对外可观察的结果断言:交给命令行的决定、接口应答、挂起列表、日志。
// node tests/unit/check-r225-forced-confirm.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const fakeHome = mkdtempSync(join(tmpdir(), 'cgui-r225-fc-home-'));
const realHome = process.env.HOME;
const realProfile = process.env.USERPROFILE;
mkdirSync(join(fakeHome, '.claude', 'gui'), { recursive: true });
writeFileSync(join(fakeHome, '.claude', 'gui', 'mcp-autoapprove.json'), JSON.stringify(['r225a']));
process.env.HOME = fakeHome;
process.env.USERPROFILE = fakeHome;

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
  return { status: r.status, body: await r.json().catch(() => null) };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitItem = async (pred) => { for (let i = 0; i < 100; i += 1) { const it = (await pendingList()).find(pred); if (it) return it; await sleep(20); } return null; };
let failed = 0;
const check = async (name, fn) => {
  try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { failed += 1; console.log(`  ✗ ${name}\n      ${String(e.message).split('\n')[0]}`); }
};
const warns = [];
const realWarn = console.warn;
console.warn = (...a) => { warns.push(a.join(' ')); };
let seq = 0;
const mkSlot = (guiMode) => ({ guiMode, sessionId: `sid-fc-${++seq}`, cwd: '/w', listeners: new Set(), earlyLines: [], exitCode: null });

await check('接受编辑 + rm:强制确认卡(forcedConfirm / noAlways / decisionReasonType 进挂起记录);不带 userConfirmed 的应答 409、卡保留、有日志;界面点允许后放行且不写规则', async () => {
  const slot = mkSlot('acceptEdits');
  const p = chat.makeCanUseTool(slot)('Bash', { command: 'rm victim.txt' }, { toolUseID: 'tu1', decisionReasonType: 'hook', decisionReason: '「接受编辑」档:删除或破坏文件的命令需要确认' });
  const item = await waitItem((i) => i.sessionId === slot.sessionId);
  assert.ok(item, '应有挂起项');
  assert.equal(item.forcedConfirm, true);
  assert.equal(item.noAlways, true);
  assert.equal(item.decisionReasonType, 'hook');
  warns.length = 0;
  const r1 = await respond(item, { decision: 'allow' });
  assert.equal(r1.status, 409, '不带 userConfirmed 的 allow → 409');
  assert.equal(r1.body?.code, 'USER_CONFIRM_REQUIRED');
  assert.ok(warns.some((w) => w.includes('[r225]') && w.includes('userConfirmed')), '应有日志');
  assert.equal((await respond(item, { decision: 'deny' })).status, 409, '不带 userConfirmed 的 deny 同样 409');
  assert.equal((await respond(item, { decision: 'allow', userConfirmed: 'yes' })).status, 409, 'userConfirmed 必须是 true');
  assert.ok((await pendingList()).some((i) => i.id === item.id), '409 之后卡保留');
  const r2 = await respond(item, { decision: 'allow', userConfirmed: true, always: true });
  assert.equal(r2.status, 200);
  const out = await p;
  assert.equal(out.behavior, 'allow');
  assert.equal(out.updatedPermissions, undefined, '强制确认卡忽略「始终允许」,不回传任何规则');
});
await check('强制确认卡:用户点拒绝(带 userConfirmed)→ 交给命令行 deny', async () => {
  const slot = mkSlot('acceptEdits');
  const p = chat.makeCanUseTool(slot)('Bash', { command: 'rm -rf dd' }, { toolUseID: 'tu2' });
  const item = await waitItem((i) => i.sessionId === slot.sessionId);
  assert.equal((await respond(item, { decision: 'deny', userConfirmed: true })).status, 200);
  const out = await p;
  assert.equal(out.behavior, 'deny');
  assert.equal(out.message, '用户拒绝执行该命令');
});
await check('接受编辑:危险命令清单其余项(命令行询问时)同样强制确认;非删除命令(curl、sed -i)与写文件不强制,不经 autoDecide 自动放行', async () => {
  for (const [tool, input, forced] of [['Bash', { command: 'git push --force origin main' }, true], ['Bash', { command: 'npm install x' }, true], ['Bash', { command: 'curl https://x' }, false], ['Bash', { command: "sed -i '' s/a/b/ s.txt" }, false], ['Write', { file_path: '/out/a.txt', content: 'A' }, false], ['WebFetch', { url: 'https://x.example/p' }, false]]) {
    const slot = mkSlot('acceptEdits');
    const p = chat.makeCanUseTool(slot)(tool, input, { toolUseID: 'tu3', decisionReasonType: 'other', ...(tool === 'Write' ? { blockedPath: '/out/a.txt' } : {}) });
    const item = await waitItem((i) => i.sessionId === slot.sessionId);
    assert.ok(item, `${tool} ${JSON.stringify(input)}:应弹卡(原生档不再自动放行)`);
    assert.equal(item.forcedConfirm === true, forced, `${tool} ${input.command || ''}:forcedConfirm`);
    assert.equal((await respond(item, { decision: 'deny', userConfirmed: true })).status, 200);
    assert.equal((await p).behavior, 'deny');
  }
});
await check('普通卡不受影响:不带 userConfirmed 的应答照常生效(白名单代答)', async () => {
  const slot = mkSlot('default');
  const p = chat.makeCanUseTool(slot)('Write', { file_path: '/w/a.txt', content: 'x' }, { toolUseID: 'tu4', decisionReasonType: 'other' });
  const item = await waitItem((i) => i.sessionId === slot.sessionId);
  assert.equal(item.forcedConfirm, undefined);
  assert.equal((await respond(item, { decision: 'allow' })).status, 200);
  assert.equal((await p).behavior, 'allow');
});
await check('rejudgePendingForMode:提问卡留着;放任全放行(不带目录授权);不打扰按执行前检查规则放行、其余拒绝;接受编辑全留着', async () => {
  const j = chat.rejudgePendingForMode;
  const R = (toolName, toolInput = {}, extra = {}) => ({ toolName, toolInput, decisionReasonType: 'other', ...extra });
  for (const mode of ['acceptEdits', 'dontAsk', 'bypassPermissions', 'default', 'plan', 'auto']) assert.equal(j(mode, R('AskUserQuestion')), null, `${mode}:提问卡留着`);
  assert.deepEqual(j('bypassPermissions', R('Bash', { command: 'rm x' }, { forcedConfirm: true })), { decision: 'allow' });
  assert.deepEqual(j('bypassPermissions', R('Write', {}, { blockedPath: '/out/a' })), { decision: 'allow' }, '越界不再记入本会话授权');
  assert.deepEqual(j('dontAsk', R('mcp__r225a__ping')), { decision: 'allow' }, 'MCP 名单放行');
  assert.deepEqual(j('dontAsk', R('Read', { file_path: '/a' })), { decision: 'deny', reason: chat.DONT_ASK_DENY_REASON });
  assert.deepEqual(j('dontAsk', R('Bash', { command: 'rm x' })), { decision: 'deny', reason: '当前为「不打扰」档:未预授权的操作一律拒绝。切换权限档位后重试。' });
  for (const t of ['Bash', 'Write', 'Read', 'WebFetch', 'mcp__r225a__ping']) assert.equal(j('acceptEdits', R(t, { command: 'rm x' })), null, `接受编辑:${t} 留着`);
  assert.deepEqual(j('acceptEdits', R('ExitPlanMode', { plan: 'x' })).decision, 'deny', '计划确认卡切出规划照旧拒绝');
  assert.equal(j('plan', R('ExitPlanMode', { plan: 'x' })), null, '规划档计划确认卡留着');
});
await check('rejudgePendingForMode:逐步确认 / 规划 / 自动照旧用 autoDecide;缺 decisionReasonType 的按越界处理,不自动放行', async () => {
  const j = chat.rejudgePendingForMode;
  assert.deepEqual(j('plan', { toolName: 'Read', toolInput: { file_path: '/a' }, decisionReasonType: 'other' }), { decision: 'allow' }, '原因已知:规划档读类照旧放行');
  assert.equal(j('plan', { toolName: 'Read', toolInput: { file_path: '/a' } }), null, '原因未知:按越界,留着');
  assert.equal(j('default', { toolName: 'mcp__r225a__ping', toolInput: {} }), null, '原因未知的 MCP 名单工具也不自动放行');
  assert.deepEqual(j('default', { toolName: 'mcp__r225a__ping', toolInput: {}, decisionReasonType: 'other' }), { decision: 'allow' }, '原因已知:照旧按名单放行');
  assert.equal(j('plan', { toolName: 'Write', toolInput: { file_path: '/a/x.js' } }).decision, 'deny', '规划档写源文件照旧拒绝');
});
await check('切档接口改走 rejudgePendingForMode(源码锚,恰好一处)', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(join(root, 'server/routes/chat.js'), 'utf8');
  assert.equal(
    (src.match(/resolvePendingForSession\(\s*sessionId,\s*\(r\) => rejudgePendingForMode\(resolvedMode, r, \{ thirdParty: tpForRejudge \}\),\s*delivered > 0 \? \{ allowedProcIds: survivingProcIds \} : undefined,\s*\);/g) || []).length,
    1,
  );
});
await check('接受编辑:工作区外写文件(命令行只给 decisionReasonType=workingDir、不给 blockedPath)按文件路径弹工作区外卡;授权此目录 → addDirectories@session;相对路径不派生(r241 起所有档位都派生)', async () => {
  const slot = mkSlot('acceptEdits');
  const p = chat.makeCanUseTool(slot)('Write', { file_path: '/out/r225/a.txt', content: 'A' }, { toolUseID: 'tu-wd1', decisionReasonType: 'workingDir', decisionReason: 'Path is outside allowed working directories', suggestions: [{ type: 'addDirectories', directories: ['/out/r225'], destination: 'session' }] });
  const item = await waitItem((i) => i.sessionId === slot.sessionId);
  assert.equal(item?.blockedPath, '/out/r225/a.txt', '挂起记录应带派生的越界路径');
  assert.deepEqual(item?.authDirs, ['/out/r225'], '挂起记录应带要授权的目录(命令行建议优先)');
  assert.equal(item?.authDirRefused, undefined);
  assert.equal((await respond(item, { decision: 'allow', authorizeDir: 'session', userConfirmed: true })).status, 200);
  const res = await p;
  assert.equal(res.behavior, 'allow');
  assert.deepEqual(res.updatedPermissions, [{ type: 'addDirectories', directories: ['/out/r225'], destination: 'session' }]);
  // r241(R225-1):「逐步确认」等其余档位同样按文件路径弹工作区外卡(原断言「逐步确认档不派生」)
  for (const [mode, input, want, why] of [['default', { file_path: '/out/r225/b.txt', content: 'B' }, '/out/r225/b.txt', 'r241:逐步确认档同样派生'], ['acceptEdits', { file_path: 'rel/b.txt', content: 'B' }, null, '相对路径不派生']]) {
    const s2 = mkSlot(mode);
    const p2 = chat.makeCanUseTool(s2)('Write', input, { toolUseID: 'tu-wd2', decisionReasonType: 'workingDir' });
    const it2 = await waitItem((i) => i.sessionId === s2.sessionId);
    assert.ok(it2, `${why}:仍应弹卡`);
    assert.equal(it2.blockedPath ?? null, want, why);
    assert.equal((await respond(it2, { decision: 'deny', userConfirmed: true })).status, 200);
    assert.equal((await p2).behavior, 'deny');
  }
});
await check('安全修复三:要授权的目录是根目录(或家目录)→ 挂起记录标拒绝;仍带 authorizeDir 应答也不回传目录授权,按仅本次允许并记日志', async () => {
  const slot = mkSlot('acceptEdits');
  const before = warns.length;
  const p = chat.makeCanUseTool(slot)('Write', { file_path: '/r225-root-file.txt', content: 'x' }, { toolUseID: 'tu-root', decisionReasonType: 'workingDir' });
  const item = await waitItem((i) => i.sessionId === slot.sessionId);
  assert.deepEqual([item?.authDirs, item?.authDirRefused], [['/'], true]);
  assert.equal((await respond(item, { decision: 'allow', authorizeDir: 'permanent', userConfirmed: true })).status, 200);
  const res = await p;
  assert.equal(res.behavior, 'allow');
  assert.equal(res.updatedPermissions, undefined, '不得回传目录授权');
  assert.ok(warns.slice(before).some((w) => w.includes('[r225]') && w.includes('仅本次允许')), '应记日志');
  const s2 = mkSlot('acceptEdits');
  const p2 = chat.makeCanUseTool(s2)('Write', { file_path: join(fakeHome, 'a.txt'), content: 'x' }, { toolUseID: 'tu-home', decisionReasonType: 'workingDir' });
  const it2 = await waitItem((i) => i.sessionId === s2.sessionId);
  assert.equal(it2?.authDirRefused, true, '家目录同样拒绝');
  assert.equal((await respond(it2, { decision: 'deny', userConfirmed: true })).status, 200);
  assert.equal((await p2).behavior, 'deny');
});

// r225 9.10 第 20c 条:「始终允许」写的规则弹卡前算好放进挂起记录(alwaysRules),允许时原样回传;不再顺带回传目录授权与切档;
// 写文件类回落为这个文件的路径规则 Edit(//<真实路径>);算不出规则的卡不给「始终允许」。
const { realpathSync } = await import('node:fs');
const wsDir = mkdtempSync(join(tmpdir(), 'cgui-r225-fc-ws-'));
const wsReal = realpathSync.native(wsDir);
const allowAlways = async (slot, toolName, input, opts) => {
  const p = chat.makeCanUseTool(slot)(toolName, input, opts);
  const item = await waitItem((i) => i.sessionId === slot.sessionId);
  assert.ok(item, '应有挂起项');
  assert.equal((await respond(item, { decision: 'allow', always: true, userConfirmed: true })).status, 200);
  return { item, out: await p };
};
await check('第 20c 条:逐步确认档写文件卡(建议只有 setMode 与目录)→ 卡上显示并回传这个文件的路径规则 Edit(//真实路径),不带目录授权与切档', async () => {
  const sug = [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }, { type: 'addDirectories', directories: [wsDir], destination: 'session' }];
  const { item, out } = await allowAlways(mkSlot('default'), 'Write', { file_path: join(wsDir, 'a.txt'), content: 'A' }, { toolUseID: 'tu-ar1', suggestions: sug });
  const rule = { toolName: 'Edit', ruleContent: `/${wsReal}/a.txt` };
  assert.deepEqual(item.alwaysRules, [`Edit(/${wsReal}/a.txt)`]);
  assert.equal(item.noAlways, undefined);
  assert.equal(out.behavior, 'allow');
  assert.deepEqual(out.updatedPermissions, [{ type: 'addRules', rules: [rule], behavior: 'allow', destination: 'userSettings' }]);
});
await check('第 20c 条:命令行建议了 addRules → 卡上显示建议的规则,回传时改写 userSettings、丢掉目录与切档', async () => {
  const sug = [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm run test:*' }], behavior: 'allow', destination: 'localSettings' },
    { type: 'addDirectories', directories: [wsDir], destination: 'session' }, { type: 'setMode', mode: 'acceptEdits', destination: 'session' }];
  const { item, out } = await allowAlways(mkSlot('acceptEdits'), 'Bash', { command: 'npm run test:unit' }, { toolUseID: 'tu-ar2', suggestions: sug });
  assert.deepEqual(item.alwaysRules, ['Bash(npm run test:*)']);
  assert.deepEqual(out.updatedPermissions, [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm run test:*' }], behavior: 'allow', destination: 'userSettings' }]);
});
await check('第 20c 条:算不出规则(读文件类、命令含 *)→ 卡上不给「始终允许」(noAlways),带 always 的应答也不写规则;MCP 工具仍按工具名', async () => {
  for (const [tool, input] of [['Read', { file_path: join(wsDir, 'r.txt') }], ['Grep', { pattern: 'x' }], ['Bash', { command: 'ls *.md' }]]) {
    const { item, out } = await allowAlways(mkSlot('acceptEdits'), tool, input, { toolUseID: `tu-ar-${tool}` });
    assert.equal(item.noAlways, true, `${tool} 应 noAlways`);
    assert.equal(item.alwaysRules, undefined, `${tool} 不应有 alwaysRules`);
    assert.equal(out.updatedPermissions, undefined, `${tool} 不应写规则`);
  }
  const { item, out } = await allowAlways(mkSlot('acceptEdits'), 'mcp__srv__ping', {}, { toolUseID: 'tu-ar-mcp' });
  assert.deepEqual(item.alwaysRules, ['mcp__srv__ping']);
  assert.deepEqual(out.updatedPermissions, [{ type: 'addRules', rules: [{ toolName: 'mcp__srv__ping' }], behavior: 'allow', destination: 'userSettings' }]);
});
await check('第 20c 条:强制确认卡不带 alwaysRules', async () => {
  const slot = mkSlot('acceptEdits');
  const p = chat.makeCanUseTool(slot)('Bash', { command: 'timeout 5 rm a.txt' }, { toolUseID: 'tu-ar-forced' });
  const item = await waitItem((i) => i.sessionId === slot.sessionId);
  assert.deepEqual([item?.forcedConfirm, item?.noAlways, item?.alwaysRules], [true, true, undefined]);
  assert.equal((await respond(item, { decision: 'deny', userConfirmed: true })).status, 200);
  assert.equal((await p).behavior, 'deny');
});
// r225 第 20c 条追加:回落的单文件规则目标是目录、根目录、家目录或家目录的上级时不写规则(目录规则放行整棵子树),卡上不给「始终允许」;
// 命令行建议里自带的规则照写。
await check('第 20c 条追加:写的路径是工作区目录、家目录、家目录的上级、指向家目录的软链接 → 不写规则;普通文件、新文件照常写单文件规则', async () => {
  const { buildAlwaysAllowUpdates } = await import(join(root, 'server/utils/permission-rules.js'));
  const { symlinkSync, realpathSync: rp } = await import('node:fs');
  const { homedir } = await import('node:os');
  const base = mkdtempSync(join(tmpdir(), 'cgui-r225-fc-tree-'));
  const home = join(base, 'Home'); const ws = join(home, 'ws');
  mkdirSync(ws, { recursive: true }); writeFileSync(join(ws, 'f.txt'), 'x'); symlinkSync(home, join(base, 'link-home'));
  const rule = (file_path, extra = {}) => buildAlwaysAllowUpdates('Write', { file_path, content: 'x' }, [], { cwd: ws, home, ...extra });
  for (const p of [ws, home, base, join(base, 'link-home'), join(ws, '..'), join(base, 'home')]) assert.deepEqual(rule(p), [], `不应写规则:${p}`);
  assert.deepEqual(buildAlwaysAllowUpdates('Write', { file_path: '/Users' }, [], { home: homedir() }), [], '/Users(家目录的上级)不应写规则');
  assert.deepEqual(buildAlwaysAllowUpdates('Edit', { file_path: '/' }, [], {}), [], '根目录不应写规则');
  const realWs = rp.native(ws);
  assert.deepEqual(rule(join(ws, 'f.txt'))[0].rules, [{ toolName: 'Edit', ruleContent: `/${realWs}/f.txt` }], '普通文件照常写');
  assert.deepEqual(rule('new.txt')[0].rules, [{ toolName: 'Edit', ruleContent: `/${realWs}/new.txt` }], '尚不存在的新文件照常写');
  const sug = [{ type: 'addRules', rules: [{ toolName: 'Edit', ruleContent: '//x/**' }], behavior: 'allow', destination: 'localSettings' }];
  assert.deepEqual(buildAlwaysAllowUpdates('Write', { file_path: ws }, sug, { cwd: ws, home }), [{ ...sug[0], destination: 'userSettings' }], '命令行建议的规则照写');
  rmSync(base, { recursive: true, force: true });
});
await check('第 20c 条追加:逐步确认档写文件卡的路径是目录 → 卡上不给「始终允许」(noAlways、没有 alwaysRules),带 always 的应答也不写规则', async () => {
  const { item, out } = await allowAlways(mkSlot('default'), 'Write', { file_path: wsDir, content: 'A' }, { toolUseID: 'tu-ar-dir', suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }] });
  assert.deepEqual([item.noAlways, item.alwaysRules], [true, undefined]);
  assert.equal(out.behavior, 'allow');
  assert.equal(out.updatedPermissions, undefined);
});
// r225 第 30 条 d 项:写文件类路径以 ~ 开头时不生成「始终允许」规则(命令行按家目录展开,按工作目录解析出的规则与实际写入位置不符),
// 卡上不给「始终允许」;~ 不在开头的照常写。
await check('第 30 条 d 项:写文件类路径以 ~ 开头 → 不写规则、逐步确认档的卡不给「始终允许」;~ 不在开头照常写', async () => {
  const { buildAlwaysAllowUpdates } = await import(join(root, 'server/utils/permission-rules.js'));
  const opts = { cwd: wsReal, home: fakeHome };
  for (const p of ['~/x.txt', '~', '~/', '~root/x.txt', '~/.bashrc']) {
    for (const tool of ['Write', 'Edit', 'MultiEdit']) assert.deepEqual(buildAlwaysAllowUpdates(tool, { file_path: p, content: 'x' }, [], opts), [], `${tool} 不应写规则:${p}`);
  }
  assert.deepEqual(buildAlwaysAllowUpdates('NotebookEdit', { notebook_path: '~/n.ipynb' }, [], opts), [], 'NotebookEdit 不应写规则');
  assert.deepEqual(buildAlwaysAllowUpdates('Write', { file_path: 'a~b.txt' }, [], opts)[0].rules, [{ toolName: 'Edit', ruleContent: `/${wsReal}/a~b.txt` }], '~ 不在开头照常写');
  const { item, out } = await allowAlways(mkSlot('default'), 'Write', { file_path: '~/x.txt', content: 'A' }, { toolUseID: 'tu-ar-tilde', suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }] });
  assert.deepEqual([item.noAlways, item.alwaysRules], [true, undefined]);
  assert.equal(out.behavior, 'allow');
  assert.equal(out.updatedPermissions, undefined);
});
// r227 A:写文件类给出的路径首尾带空白(JS trim 会去掉的字符)时不写规则(命令行展开路径时先 trim,按原样解析得出的规则可能与实际写入位置不符),
// 卡上不给「始终允许」;空串、全空白串不写;路径中间的空白照常写。非 ASCII 空白一律用字符码构造,源码里不放这些字符。
await check('r227 A:写文件类路径首尾带空白 → 不写规则、逐步确认档的卡不给「始终允许」;空串与全空白串不写;中间空格照常写', async () => {
  const { buildAlwaysAllowUpdates } = await import(join(root, 'server/utils/permission-rules.js'));
  const opts = { cwd: wsReal, home: fakeHome };
  const ch = (code) => String.fromCharCode(code);
  for (const code of [0x20, 0xa0, 0xfeff, 0x3000, 0x2028]) {
    const p = ch(code) + 'note.txt';
    const label = `开头 U+${code.toString(16).toUpperCase().padStart(4, '0')}`;
    for (const tool of ['Write', 'Edit', 'MultiEdit']) assert.deepEqual(buildAlwaysAllowUpdates(tool, { file_path: p, content: 'x' }, [], opts), [], `${tool} 不应写规则:${label}`);
    assert.deepEqual(buildAlwaysAllowUpdates('NotebookEdit', { notebook_path: p }, [], opts), [], `NotebookEdit 不应写规则:${label}`);
  }
  for (const [p, label] of [['note.txt ', '结尾 U+0020'], [' note.txt ', '首尾都有'], [' ~/x.txt', '开头空白 + ~/x.txt']]) {
    for (const tool of ['Write', 'Edit', 'MultiEdit']) assert.deepEqual(buildAlwaysAllowUpdates(tool, { file_path: p, content: 'x' }, [], opts), [], `${tool} 不应写规则:${label}`);
  }
  for (const [p, label] of [['', '空串'], ['   ', '全空白串(半角空格)'], [ch(0xa0) + ch(0x3000) + ch(0xa0), '全空白串(U+00A0 与 U+3000)']]) {
    assert.deepEqual(buildAlwaysAllowUpdates('Write', { file_path: p, content: 'x' }, [], opts), [], `Write 不应写规则:${label}`);
    assert.deepEqual(buildAlwaysAllowUpdates('NotebookEdit', { notebook_path: p }, [], opts), [], `NotebookEdit 不应写规则:${label}`);
  }
  assert.deepEqual(buildAlwaysAllowUpdates('Write', { file_path: 'my note.txt', content: 'x' }, [], opts)[0].rules, [{ toolName: 'Edit', ruleContent: `/${wsReal}/my note.txt` }], '路径中间的空格照常写');
  const slot = mkSlot('default');
  slot.cwd = wsReal;
  const { item, out } = await allowAlways(slot, 'Write', { file_path: ' note.txt', content: 'A' }, { toolUseID: 'tu-ar-ws', suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }] });
  assert.deepEqual([item.noAlways, item.alwaysRules], [true, undefined]);
  assert.equal(out.behavior, 'allow');
  assert.equal(out.updatedPermissions, undefined);
});
rmSync(wsDir, { recursive: true, force: true });

console.warn = realWarn;
server.close();
process.env.HOME = realHome;
if (realProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = realProfile;
rmSync(fakeHome, { recursive: true, force: true });
if (failed) { console.log(`check-r225-forced-confirm: ${failed} 项失败`); process.exit(1); }
console.log('check-r225-forced-confirm: 全部通过');
process.exit(0);
