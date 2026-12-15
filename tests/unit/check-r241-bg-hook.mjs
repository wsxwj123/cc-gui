#!/usr/bin/env node
// r241 T4(NAT-8b)后台代理删除仍先问:
//   A. 钩子配置(server/utils/bg-hook-settings.js):按档位挂哪个事件、时限余量、`|| exit 2` 包装真跑、文件按内容取名;
//   B. 派发前的钩子开关检查(四层设置);
//   C. 钩子脚本 PreToolUse 分支真跑,连真实的 /api/permissions/request 路由(强制确认、409、允许、拒绝、超时撤卡、各种失败出口);
//   D. 路由按 hookEvent 由服务端判强制确认,不采信请求体。
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, copyFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOOK = join(root, 'server/hooks/permission-request-hook.mjs');
const { bgHookSettings, writeBgHookSettings, bgHookWaitMs, hooksOffReason, managedSettingsPath, BG_HOOK_TIMEOUT_S, BG_HOOK_WAIT_MAX_MS } =
  await import('../../server/utils/bg-hook-settings.js');
const express = (await import('express')).default;
const permRouter = (await import('../../server/routes/permissions.js')).default;
const { clients } = await import('../../server/broadcast.js');

let pass = 0, fail = 0;
async function check(name, fn) {
  try { await fn(); pass += 1; console.log(`  ok  ${name}`); }
  catch (e) { fail += 1; console.log(`  FAIL ${name}\n       ${e?.message || e}`); }
}
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'r241-bg-hook-')));
const cfgOf = (o) => JSON.parse(bgHookSettings({ port: 6677, node: '/n', script: '/s', dir: scratch, ...o }).text);

console.log('A. 钩子配置');
await check('A1 三档都挂 PreToolUse(matcher Bash|PowerShell);acceptEdits 只挂它,default / plan 另挂 PermissionRequest(matcher *),两个事件同一条命令', () => {
  const a = cfgOf({ mode: 'acceptEdits' });
  assert.deepEqual(Object.keys(a.hooks), ['PreToolUse']);
  assert.equal(a.hooks.PreToolUse[0].matcher, 'Bash|PowerShell');
  for (const mode of ['default', 'plan']) {
    const c = cfgOf({ mode });
    assert.deepEqual(Object.keys(c.hooks).sort(), ['PermissionRequest', 'PreToolUse']);
    assert.equal(c.hooks.PreToolUse[0].matcher, 'Bash|PowerShell');
    assert.equal(c.hooks.PermissionRequest[0].matcher, '*');
    assert.deepEqual(c.hooks.PreToolUse[0].hooks, c.hooks.PermissionRequest[0].hooks);
    assert.deepEqual(c.hooks.PreToolUse[0].hooks, a.hooks.PreToolUse[0].hooks);
  }
});
await check('A2 命令时限 600 秒,脚本等卡上限 295 秒,余量不少于 300 秒;钩子脚本里的上限与配置模块一致', () => {
  const entry = cfgOf({ mode: 'acceptEdits' }).hooks.PreToolUse[0].hooks[0];
  assert.equal(entry.timeout, 600);
  assert.equal(BG_HOOK_TIMEOUT_S, 600);
  assert.ok(BG_HOOK_TIMEOUT_S * 1000 - BG_HOOK_WAIT_MAX_MS >= 300_000);
  const m = readFileSync(HOOK, 'utf8').match(/const WAIT_MAX_MS = ([\d_]+);/);
  assert.ok(m, '钩子脚本里找不到 WAIT_MAX_MS');
  assert.equal(Number(m[1].replace(/_/g, '')), BG_HOOK_WAIT_MAX_MS);
});
await check('A3 等卡时限只许缩短:超过上限、认不出、不为正都按上限', () => {
  assert.equal(bgHookWaitMs('15000'), 15000);
  assert.equal(bgHookWaitMs(900000), BG_HOOK_WAIT_MAX_MS);
  for (const v of [undefined, '', 'abc', 0, -5, NaN]) assert.equal(bgHookWaitMs(v), BG_HOOK_WAIT_MAX_MS, String(v));
});
await check('A4 命令形态:引号、端口、等卡毫秒、`|| exit 2` 结尾;Windows 用双引号', () => {
  const { text } = bgHookSettings({ mode: 'acceptEdits', port: 7761, node: "/a b/no'de", script: '/x y/h.mjs', waitMs: '15000', dir: scratch, platform: 'darwin' });
  const cmd = JSON.parse(text).hooks.PreToolUse[0].hooks[0].command;
  assert.equal(cmd, `'/a b/no'\\''de' '/x y/h.mjs' 7761 15000 || exit 2`);
  const w = bgHookSettings({ mode: 'default', port: 7761, node: 'C:\\n o\\node.exe', script: 'C:\\s\\h.mjs', dir: scratch, platform: 'win32' });
  assert.equal(JSON.parse(w.text).hooks.PermissionRequest[0].hooks[0].command, `"C:\\n o\\node.exe" "C:\\s\\h.mjs" 7761 ${BG_HOOK_WAIT_MAX_MS} || exit 2`);
});
await check('A5 文件按内容取名:同内容同名,不同档位或端口不同名,default 与 plan 同名', () => {
  const f = (o) => bgHookSettings({ port: 6677, node: '/n', script: '/s', dir: scratch, ...o }).file;
  assert.equal(f({ mode: 'acceptEdits' }), f({ mode: 'acceptEdits' }));
  assert.notEqual(f({ mode: 'acceptEdits' }), f({ mode: 'default' }));
  assert.notEqual(f({ mode: 'acceptEdits' }), f({ mode: 'acceptEdits', port: 6678 }));
  assert.equal(f({ mode: 'default' }), f({ mode: 'plan' }));
  assert.ok(f({ mode: 'acceptEdits' }).startsWith(join(scratch, 'bg-hook-pretooluse-')));
});
await check('A6 落盘:内容一致、重复写不变、不留临时文件', async () => {
  const dir = join(scratch, 'gui');
  const s = bgHookSettings({ mode: 'acceptEdits', port: 6677, node: '/n', script: '/s', dir });
  assert.equal(await writeBgHookSettings(s), s.file);
  assert.equal(await writeBgHookSettings(s), s.file);
  assert.equal(readFileSync(s.file, 'utf8'), s.text);
  assert.deepEqual(readdirSync(dir).filter((n) => n.endsWith('.tmp')), []);
});
await check('A7 包装真跑:node 不存在、脚本不存在时整条命令退出码都是 2', () => {
  for (const [node, script] of [[join(scratch, 'no-node'), HOOK], [process.execPath, join(scratch, 'no-hook.mjs')]]) {
    const cmd = JSON.parse(bgHookSettings({ mode: 'acceptEdits', port: 1, node, script, dir: scratch }).text).hooks.PreToolUse[0].hooks[0].command;
    const r = spawnSync('/bin/sh', ['-c', cmd], { input: '{}', encoding: 'utf8' });
    assert.equal(r.status, 2, `${cmd} → ${r.status}`);
  }
});

console.log('B. 派发前的钩子开关检查');
const layout = (name) => {
  const base = join(scratch, name);
  const home = join(base, 'home'), cwd = join(base, 'ws'), managedFile = join(base, 'managed.json');
  mkdirSync(join(home, '.claude'), { recursive: true }); mkdirSync(join(cwd, '.claude'), { recursive: true });
  return { home, cwd, managedFile, env: {}, put: (rel, v) => writeFileSync(rel, typeof v === 'string' ? v : JSON.stringify(v)) };
};
await check('B1 四层都没有设置、空文件、带 BOM 的合法 JSON:不拦', async () => {
  const L = layout('b1');
  assert.equal(await hooksOffReason(L), null);
  L.put(join(L.cwd, '.claude', 'settings.json'), '  ');
  L.put(join(L.home, '.claude', 'settings.json'), String.fromCharCode(0xFEFF) + JSON.stringify({ disableAllHooks: false }));
  assert.equal(await hooksOffReason(L), null);
});
await check('B2 任何一层 disableAllHooks 为 true 都拦,原因说清是哪一层', async () => {
  for (const [label, rel] of [['托管设置', (L) => L.managedFile], ['用户设置', (L) => join(L.home, '.claude', 'settings.json')],
    ['项目设置', (L) => join(L.cwd, '.claude', 'settings.json')], ['项目本地设置', (L) => join(L.cwd, '.claude', 'settings.local.json')]]) {
    const L = layout(`b2-${label}`);
    L.put(rel(L), { disableAllHooks: true });
    const why = await hooksOffReason(L);
    assert.ok(why && why.startsWith(label) && why.includes('disableAllHooks'), `${label}:${why}`);
  }
});
await check('B3 allowManagedHooksOnly 只在托管层算', async () => {
  const L = layout('b3');
  L.put(join(L.home, '.claude', 'settings.json'), { allowManagedHooksOnly: true });
  assert.equal(await hooksOffReason(L), null);
  L.put(L.managedFile, { allowManagedHooksOnly: true });
  assert.match(await hooksOffReason(L), /托管设置.*allowManagedHooksOnly/);
});
await check('B4 文件读不懂(不是 JSON、是数组、是目录)都拦', async () => {
  for (const [i, v] of ['{oops', '[1]'].entries()) {
    const L = layout(`b4-${i}`);
    L.put(join(L.cwd, '.claude', 'settings.local.json'), v);
    assert.match(await hooksOffReason(L), /项目本地设置.*读不懂/);
  }
  const L = layout('b4-dir');
  mkdirSync(join(L.cwd, '.claude', 'settings.json'));
  assert.match(await hooksOffReason(L), /项目设置.*读不懂/);
});
await check('B5 CLAUDE_CONFIG_DIR 指的目录也查;托管设置路径按平台', async () => {
  const L = layout('b5');
  const alt = join(scratch, 'b5', 'alt'); mkdirSync(alt, { recursive: true });
  L.put(join(alt, 'settings.json'), { disableAllHooks: true });
  assert.match(await hooksOffReason({ ...L, env: { CLAUDE_CONFIG_DIR: alt } }), /用户设置/);
  assert.equal(managedSettingsPath('darwin'), '/Library/Application Support/ClaudeCode/managed-settings.json');
  assert.equal(managedSettingsPath('win32', { ProgramFiles: 'D:\\PF' }), 'D:\\PF\\ClaudeCode\\managed-settings.json');
  assert.equal(managedSettingsPath('linux'), '/etc/claude-code/managed-settings.json');
});

// ---------- C / D:真实路由 + 真跑钩子脚本 ----------
const broadcasts = [];
clients.add({ readyState: 1, send: (m) => { try { broadcasts.push(JSON.parse(m)); } catch {} } });
const app = express(); app.use(express.json()); app.use('/api', permRouter);
const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const PORT = server.address().port;
const BASE = `http://127.0.0.1:${PORT}`;
const DEAD = await new Promise((r) => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pending = async () => (await (await fetch(`${BASE}/api/permissions/pending`)).json()).items;
async function waitPending(pred, ms = 8000) {
  const t = Date.now();
  while (Date.now() - t < ms) { const it = (await pending()).find(pred); if (it) return it; await sleep(100); }
  return null;
}
const respond = (it, body) => fetch(`${BASE}/api/permissions/respond/${it.id}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CGUI-Nonce': it.nonce }, body: JSON.stringify(body) });
function runHook(input, { port = PORT, wait = 8000, script = HOOK } = {}) {
  const p = spawn(process.execPath, [script, String(port), String(wait)], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, CGUI_HOOK_TIMEOUT_MS: '' } });
  let out = '', err = '';
  p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
  p.stdin.end(typeof input === 'string' ? input : JSON.stringify(input));
  return new Promise((resolve) => p.on('close', (code) => resolve({ out, err, code })));
}
const pre = (command, extra = {}) => ({ hook_event_name: 'PreToolUse', session_id: 'bg-sid', cwd: '/tmp/ws', permission_mode: 'acceptEdits',
  tool_name: 'Bash', tool_input: { command }, tool_use_id: 'toolu_r241', ...extra });
const decisionOf = (out) => JSON.parse(out).hookSpecificOutput;

console.log('C. 钩子脚本 PreToolUse 分支');
await check('C1 rm 命中:卡为强制确认、标后台代理、记 toolUseID;不带 userConfirmed 回 409 卡保留;界面允许后输出 allow', async () => {
  const run = runHook(pre('rm f.txt'));
  const it = await waitPending((i) => i.toolInput?.command === 'rm f.txt');
  assert.ok(it, '没有挂起的卡');
  assert.equal(it.forcedConfirm, true); assert.equal(it.bgAgent, true);
  assert.equal(it.hookEvent, 'PreToolUse'); assert.equal(it.toolUseID, 'toolu_r241');
  assert.equal((await respond(it, { decision: 'allow' })).status, 409);
  assert.ok((await pending()).some((i) => i.id === it.id), '409 之后卡应保留');
  assert.equal((await respond(it, { decision: 'allow', userConfirmed: true })).status, 200);
  const r = await run;
  assert.equal(r.code, 0);
  assert.deepEqual(decisionOf(r.out), { hookEventName: 'PreToolUse', permissionDecision: 'allow' });
});
await check('C2 拒绝:输出 deny,原因是字符串(应答里的原因不是字符串时换成固定文案)', async () => {
  const run = runHook(pre('rm -rf d'));
  const it = await waitPending((i) => i.toolInput?.command === 'rm -rf d');
  await respond(it, { decision: 'deny', userConfirmed: true, reason: { x: 1 } });
  const d = decisionOf((await run).out);
  assert.equal(d.permissionDecision, 'deny');
  assert.equal(d.permissionDecisionReason, '用户在 cc-gui 中拒绝了该操作。');
});
await check('C3 不命中(ls、mkdir)与非命令工具:不输出、退出码 0、不弹卡', async () => {
  const before = (await pending()).length;
  for (const input of [pre('ls -la'), pre('mkdir d1'), pre('x', { tool_name: 'Write', tool_input: { file_path: '/tmp/ws/a', content: 'x' } })]) {
    const r = await runHook(input);
    assert.equal(r.code, 0); assert.equal(r.out, '');
  }
  assert.equal((await pending()).length, before);
});
await check('C4 等卡超时:先中止请求(服务端删挂起记录并广播撤卡)再输出 deny「等待授权超过 2 秒」', async () => {
  const t0 = Date.now();
  const r = await runHook(pre("find . -name '*.tmp' -delete"), { wait: 2000 });
  assert.ok(Date.now() - t0 >= 1500, '没有等满时限');
  const d = decisionOf(r.out);
  assert.equal(d.permissionDecision, 'deny');
  assert.match(d.permissionDecisionReason, /^等待授权超过 2 秒，本次操作按拒绝处理。$/);
  await sleep(300);
  assert.equal((await pending()).filter((i) => String(i.toolInput?.command).includes('find .')).length, 0, '挂起记录没删');
  assert.ok(broadcasts.some((b) => b.type === 'permission:resolved' && b.decision === 'timeout'), '没有广播撤卡');
});
await check('C5 连不上 cc-gui:输出 deny「无法连接 cc-gui」', async () => {
  const d = decisionOf((await runHook(pre('rm f.txt'), { port: DEAD })).out);
  assert.equal(d.permissionDecision, 'deny');
  assert.match(d.permissionDecisionReason, /无法连接 cc-gui/);
});
await check('C6 读不懂的输入、缺工具名、不认识的事件:退出码 2 + stderr,不输出 JSON,不弹卡', async () => {
  const before = (await pending()).length;
  for (const input of ['nope', '[1]', pre('rm f.txt', { tool_name: undefined }), { ...pre('rm f.txt'), hook_event_name: 'PostToolUse' }, { tool_name: 'Bash' }]) {
    const r = await runHook(input);
    assert.equal(r.code, 2, JSON.stringify(input)); assert.equal(r.out, ''); assert.match(r.err, /按拒绝处理/);
  }
  assert.equal((await pending()).length, before);
});
await check('C7 判定模块加载失败:退出码 2,不放行也不弹卡', async () => {
  const dir = join(scratch, 'lonely', 'hooks'); mkdirSync(dir, { recursive: true });
  const copy = join(dir, 'permission-request-hook.mjs'); copyFileSync(HOOK, copy);
  const r = await runHook(pre('rm f.txt'), { script: copy });
  assert.equal(r.code, 2); assert.equal(r.out, ''); assert.match(r.err, /判定模块加载失败/);
});

await check('C8 判定卡住(换成死循环的判定模块):5 秒到点按退出码 2 拦下,不输出 JSON、不弹卡', async () => {
  const base = join(scratch, 'stuck');
  mkdirSync(join(base, 'hooks'), { recursive: true }); mkdirSync(join(base, 'utils'), { recursive: true });
  const copy = join(base, 'hooks', 'permission-request-hook.mjs'); copyFileSync(HOOK, copy);
  writeFileSync(join(base, 'utils', 'perm-shared.js'), 'export function isHookConfirmCommand() { for (;;) {} }\n');
  const before = (await pending()).length;
  const t0 = Date.now();
  const r = await runHook(pre('rm f.txt'), { script: copy });
  const ms = Date.now() - t0;
  assert.equal(r.code, 2); assert.equal(r.out, ''); assert.match(r.err, /判定超过 5 秒/);
  assert.ok(ms >= 4500 && ms < 9000, `用时 ${ms} 毫秒`);
  assert.equal((await pending()).length, before);
});
await check('C11 判定结果不是布尔值(复审建议 2,换成返回字符串、数字、undefined、null、对象、Promise 的判定模块):按出错处理,退出码 2,不输出 JSON、不弹卡;返回 false 照常放行', async () => {
  const stubs = [['str', "'yes'"], ['num', '1'], ['undef', 'undefined'], ['null', 'null'], ['obj', '({ needsConfirm: true })'], ['promise', 'Promise.resolve(true)'], ['false', 'false']];
  for (const [name, ret] of stubs) {
    const base = join(scratch, `nonbool-${name}`);
    mkdirSync(join(base, 'hooks'), { recursive: true }); mkdirSync(join(base, 'utils'), { recursive: true });
    const copy = join(base, 'hooks', 'permission-request-hook.mjs'); copyFileSync(HOOK, copy);
    writeFileSync(join(base, 'utils', 'perm-shared.js'), `export function isHookConfirmCommand() { return ${ret}; }\n`);
    const before = (await pending()).length;
    const r = await runHook(pre('rm f.txt'), { script: copy });
    if (name === 'false') { assert.equal(r.code, 0, name); assert.equal(r.out, '', name); }
    else { assert.equal(r.code, 2, name); assert.equal(r.out, '', name); assert.match(r.err, /判定结果不是布尔值|判定出错/, name); }
    assert.equal((await pending()).length, before, name);
  }
});
await check('C9 审计原例真跑钩子:判定很快返回,按命中转卡(赋值之后的 rm)', async () => {
  const cmd = `A="(${'sudo -- '.repeat(34)}x)" rm e.txt`;
  const t0 = Date.now();
  const run = runHook(pre(cmd), { wait: 1500 });
  const it = await waitPending((i) => i.toolInput?.command === cmd);
  assert.ok(it, '没有挂起的卡'); assert.ok(Date.now() - t0 < 5000, '判定太慢');
  const d = decisionOf((await run).out);
  assert.equal(d.permissionDecision, 'deny');
});

await check('C10 按 permission_mode 分流:逐步确认、规划、不打扰档不判定(不输出、不弹卡);接受编辑、放任、自动、没报档、认不出的档位照常判定转卡', async () => {
  const before = (await pending()).length;
  for (const mode of ['default', 'plan', 'dontAsk']) {
    const r = await runHook(pre('rm f.txt', { permission_mode: mode }));
    assert.equal(r.code, 0, mode); assert.equal(r.out, '', mode);
  }
  assert.equal((await pending()).length, before, '不判定的档位不应弹卡');
  for (const mode of ['acceptEdits', 'bypassPermissions', 'auto', undefined, 'weird', 42]) {
    const cmd = `rm c10-${String(mode)}.txt`;
    const run = runHook(pre(cmd, { permission_mode: mode }));
    const it = await waitPending((i) => i.toolInput?.command === cmd);
    assert.ok(it, `${String(mode)}:没有挂起的卡`); assert.equal(it.forcedConfirm, true);
    await respond(it, { decision: 'deny', userConfirmed: true });
    assert.equal(decisionOf((await run).out).permissionDecision, 'deny', String(mode));
  }
});

console.log('D. 路由按 hookEvent 判强制确认');
const post = (body) => { const c = new AbortController(); fetch(`${BASE}/api/permissions/request`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: c.signal }).catch(() => {}); return c; };
await check('D1 PermissionRequest 按窄判据重判;PreToolUse 与认不出的 hookEvent 一律强制确认;请求体里的 forcedConfirm 不采信', async () => {
  const cases = [
    [{ hookEvent: 'PermissionRequest', toolName: 'Bash', toolInput: { command: 'rm d1-a.txt' } }, true, 'PermissionRequest'],
    [{ hookEvent: 'PermissionRequest', toolName: 'Bash', toolInput: { command: 'curl -s http://x/d1' }, forcedConfirm: true }, false, 'PermissionRequest'],
    [{ hookEvent: 'PermissionRequest', toolName: 'Write', toolInput: { file_path: '/d1/w', content: '' } }, false, 'PermissionRequest'],
    [{ toolName: 'Bash', toolInput: { command: 'echo d1-none' }, forcedConfirm: false }, true, 'PreToolUse'],
    [{ hookEvent: 'Whatever', toolName: 'Bash', toolInput: { command: 'echo d1-odd' } }, true, 'PreToolUse'],
  ];
  const ctls = [];
  for (const [body, forced, ev] of cases) {
    ctls.push(post({ ...body, bgAgent: true }));
    const key = JSON.stringify(body.toolInput);
    const it = await waitPending((i) => JSON.stringify(i.toolInput) === key);
    assert.ok(it, `没挂上:${key}`);
    assert.equal(it.forcedConfirm === true, forced, `${key} forcedConfirm`);
    assert.equal(it.hookEvent, ev, `${key} hookEvent`);
  }
  for (const c of ctls) c.abort();
});

server.close();
console.log(`\n—— check-r241-bg-hook: ${pass} 绿 / ${fail} 红(共 ${pass + fail} 条)——`);
process.exit(fail ? 1 : 0);
