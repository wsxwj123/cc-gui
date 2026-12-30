#!/usr/bin/env node
// r250 T5 —— 确认卡通道(access-server.js + cu-access.js)单测:
// 握手/工具描述/参数校验/错误映射、应用匹配(大小写/精确/找不到/歧义/禁止/已获准/混合)、
// 权限档两档、同会话排队与共用 10 分钟窗口(注入时钟)、超时/拒绝冷却 30 秒、批准 session/always
// 与重启等待/失败文本、respond 校验、pending 与 WS 载荷、卸载取消/会话结束取消、审计日志、令牌校验。
// 跑法:node tests/unit/check-r250-cu-access.mjs(自动在隔离 HOME 子进程里跑,不碰真实 ~/.claude-gui)。
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const PRELOAD = pathToFileURL(join(HERE, 'q8-helpers', 'cu-preload.mjs')).href;

if (!process.argv.includes('--inner')) {
  const tmp = fs.mkdtempSync(join(os.tmpdir(), 'cgui-r250-cu-access-'));
  const home = join(tmp, 'home');
  fs.mkdirSync(join(home, '.claude', 'projects'), { recursive: true });
  fs.mkdirSync(join(home, '.claude-gui'), { recursive: true });
  const env = { ...process.env, CU_TEST_HOME: home, HOME: home, USERPROFILE: home, CGUI_DISABLE_FILE_WATCHER: '1' };
  const r = spawnSync(process.execPath, ['--import', PRELOAD, fileURLToPath(import.meta.url), '--inner'], { env, stdio: 'inherit' });
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  process.exit(r.status === null ? 1 : r.status);
}

const cu = await import('../../server/computer-use/cu-access.js');
const appsMod = await import('../../server/computer-use/cu-apps.js');

let passed = 0;
let failed = 0;
async function check(id, title, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`ok   ${id}${title ? ` ${title}` : ''}`);
  } catch (e) {
    failed += 1;
    const at = e.stack ? e.stack.split('\n').find((l) => l.includes('check-r250-cu-access')) : '';
    console.log(`FAIL ${id}${title ? ` ${title}` : ''}\n     ${String(e.message).split('\n').slice(0, 4).join(' ')}\n     ${at || ''}`);
  }
}

const APPS = [
  { id: 'com.apple.TextEdit', name: 'TextEdit' },
  { id: 'com.apple.Terminal', name: 'Terminal' },
  { id: 'com.example.Dup', name: 'DupApp' },
  { id: 'com.example.Dup2', name: 'dupapp' },
  { id: 'com.example.Notes', name: 'Notes' },
];
const emptyGrantsStore = () => ({
  version: 2, screenScope: { granted: false, grantedAt: null },
  clipboard: { granted: false, grantedAt: null }, browserProfile: { granted: false, grantedAt: null },
  foreground: { granted: false, grantedAt: null, expiresAt: null }, apps: {},
});
function makeClock(start = 1_000_000) {
  let now = start;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimer: (fn, ms) => { const id = ++seq; timers.set(id, { fn, at: now + Math.max(0, ms) }); return id; },
    clearTimer: (id) => { timers.delete(id); },
    advance(ms) {
      now += ms;
      for (;;) {
        let next = null;
        for (const [id, t] of timers) if (t.at <= now && (!next || t.at < next.at)) next = { id, ...t };
        if (!next) break;
        timers.delete(next.id);
        next.fn();
      }
    },
    pending: () => timers.size,
  };
}

function makeEnv(over = {}) {
  const clock = makeClock();
  const events = [];
  const logs = [];
  const calls = { restart: [], restartAll: [] };
  const state = { enabled: over.enabled !== false };
  let grantsStore = over.grants ? JSON.parse(JSON.stringify(over.grants)) : emptyGrantsStore();
  const tokens = new Map();
  const revoked = new Set();
  const modes = new Map();
  let seq = 0;
  const deps = {
    platform: 'darwin',
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    broadcast: (e) => events.push(JSON.parse(JSON.stringify(e))),
    readState: () => ({ enabled: state.enabled, thirdPartyLoad: true, migratedFrom: null }),
    readGrants: () => JSON.parse(JSON.stringify(grantsStore)),
    writeGrants: (n) => { grantsStore = JSON.parse(JSON.stringify(n)); return grantsStore; },
    listInstalledApps: () => (over.apps ? over.apps : APPS),
    verifyToken: (t) => (tokens.has(t) ? { sessionId: tokens.get(t) } : null),
    isTokenRevoked: (t) => revoked.has(t),
    grantTokenMatches: (t) => t === 'good-panel-token',
    triggerRestart: async (sid, opts) => {
      calls.restart.push({ sid, opts });
      if (typeof over.triggerRestart === 'function') return over.triggerRestart(sid, opts);
      return { restarted: true };
    },
    restartAll: async (opts) => {
      calls.restartAll.push(opts);
      if (typeof over.restartAll === 'function') return over.restartAll(opts);
      return { ok: true, restarted: 1 };
    },
    getSessionMode: (sid) => (over.mode ? over.mode(sid) : (modes.get(sid) || 'default')),
    getSessionTitle: (sid) => (over.title ?? `Title ${sid}`),
    log: (line) => logs.push(line),
    generateId: () => `req-${++seq}`,
    ...(over.deps || {}),
  };
  const svc = cu.createCuAccessService(deps);
  const issue = (sessionId) => { const t = `tok-${sessionId}-${Math.random().toString(16).slice(2)}`; tokens.set(t, sessionId); return t; };
  return {
    svc, clock, events, logs, calls, state, issue, modes,
    grants: () => grantsStore,
    setGrants: (g) => { grantsStore = JSON.parse(JSON.stringify(g)); },
    revoke: (t) => { tokens.delete(t); revoked.add(t); },
    setMode: (sid, mode) => modes.set(sid, mode),
    requestEvents: () => events.filter((e) => e.type === 'cu:access-request'),
    resolvedEvents: () => events.filter((e) => e.type === 'cu:access-resolved'),
  };
}
const flush = () => new Promise((r) => setTimeout(r, 0));

await check('A01', '请求校验与令牌/停用顺序', async () => {
  const env = makeEnv();
  const tok = env.issue('s1');
  const req = (body, token = tok) => env.svc.handleRequest({ token, body });
  await assert.rejects(() => env.svc.handleRequest({ token: 'bad', body: { apps: ['TextEdit'], reason: 'x' } }), (e) => e.status === 401 && e.code === 'CU_ACCESS_TOKEN_INVALID' && e.error === '访问令牌无效。');
  const old = env.issue('s1'); env.revoke(old);
  await assert.rejects(() => env.svc.handleRequest({ token: old, body: { apps: ['TextEdit'], reason: 'x' } }), (e) => e.status === 409 && e.code === 'CU_SESSION_GONE' && e.error === '会话已结束。');
  await assert.rejects(() => req({ reason: '缺申请项' }), (e) => e.status === 400 && e.code === 'CU_INVALID_ARGUMENT' && e.error === '至少要申请一个应用、剪贴板或浏览器。');
  for (const reason of [undefined, '', 'x'.repeat(501), 123]) {
    await assert.rejects(() => req({ apps: ['TextEdit'], ...(reason === undefined ? {} : { reason }) }), (e) => e.status === 400 && e.error === 'reason 必须是不超过 500 字的文本。');
  }
  await assert.rejects(() => req({ apps: ['TextEdit'], reason: 'x' }, 'wrong'), (e) => e.status === 401);
  env.state.enabled = false;
  await assert.rejects(() => req({ apps: ['TextEdit'], reason: 'x' }, 'wrong'), (e) => e.status === 409 && e.code === 'CU_ACCESS_DISABLED' && e.error === '电脑操控已停用。');
  env.state.enabled = true;
  env.setMode('s1', 'dontAsk');
  const ok = await req({ apps: ['TextEdit'], reason: 'x'.repeat(500) });
  assert.ok(ok.ok && ok.text.includes('不打扰'), '500 字 reason 合法');
});

await check('A02-1', 'WS 载荷字段/items 形状/pending/expiresAt 为 null（永不超时）', async () => {
  const env = makeEnv();
  const tok = env.issue('s1');
  const p = env.svc.handleRequest({ token: tok, body: { apps: ['TextEdit'], reason: '整理 TextEdit 文档' } });
  await flush();
  const ev = env.requestEvents()[0];
  assert.ok(ev, '应广播 cu:access-request');
  assert.deepEqual(Object.keys(ev.payload).sort(), ['expiresAt', 'id', 'items', 'reason', 'sessionId', 'sessionTitle']);
  assert.equal(ev.payload.sessionId, 's1');
  assert.equal(ev.payload.sessionTitle, 'Title s1');
  assert.deepEqual(ev.payload.items, [{ kind: 'app', id: 'com.apple.TextEdit', name: 'TextEdit', forbidden: null }]);
  assert.equal(ev.payload.expiresAt, null);
  const pend = env.svc.listPending();
  assert.equal(pend.length, 1);
  assert.equal(pend[0].id, ev.payload.id);
  assert.equal(pend[0].expiresAt, null);
  assert.equal(env.logs.length, 0, '弹卡时不记决定日志');
  env.svc.respond(ev.payload.id, 'deny');
  const res = await p;
  assert.equal(res.text, '用户拒绝了：TextEdit。不要再次申请这些项目，也不要换用其他工具绕过；请告诉用户你需要什么，或改用不需要这些项目的做法。');
  assert.deepEqual(res.denied, [{ kind: 'app', id: 'com.apple.TextEdit', name: 'TextEdit', reason: 'user' }]);
  assert.equal(env.svc.listPending().length, 0);
  assert.ok(env.logs.some((l) => l.includes(`[cu-access] session=${cu.cuShortSessionId('s1')} decision=deny items=app:com.apple.TextEdit`)));
});

await check('A03-1', '应用匹配:大小写/精确/找不到/歧义/模糊/禁止/混合/已获准', async () => {
  const env = makeEnv();
  const tok = env.issue('s1');
  const call = (body) => env.svc.handleRequest({ token: tok, body });
  const p1 = call({ apps: ['textedit'], reason: '大小写' });
  await flush();
  assert.equal(env.requestEvents().length, 1, '大小写不敏感应匹配到 TextEdit 并弹卡');
  assert.equal(env.requestEvents()[0].payload.items[0].id, 'com.apple.TextEdit');
  await env.svc.respond(env.requestEvents()[0].payload.id, 'deny');
  const r1 = await p1;
  assert.ok(r1.text.includes('用户拒绝了：TextEdit'));
  env.events.length = 0;
  env.clock.advance(30_001);
  const p2 = call({ apps: ['com.apple.TextEdit'], reason: 'bundle id' });
  await flush();
  assert.equal(env.requestEvents().length, 1, 'bundle id 精确匹配');
  await env.svc.respond(env.requestEvents()[0].payload.id, 'deny');
  const r2 = await p2;
  assert.ok(r2.text.includes('用户拒绝了：TextEdit'));
  env.events.length = 0;
  const nf = await call({ apps: ['R250不存在的应用'], reason: '找不到' });
  assert.equal(nf.text, '找不到名为「R250不存在的应用」的应用。请改用 bundle id（macOS）或可执行文件完整路径（Windows）重新申请。');
  assert.equal(nf.denied[0].reason, 'not_found');
  const fuzzy = await call({ apps: ['Text'], reason: '模糊' });
  assert.equal(fuzzy.denied[0].reason, 'not_found', '模糊匹配不算');
  const amb = await call({ apps: ['DupApp'], reason: '歧义' });
  assert.equal(amb.denied[0].reason, 'not_found');
  assert.ok(amb.text.startsWith('找到多个名为「DupApp」的应用，请改用 bundle id（macOS）或可执行文件完整路径（Windows）指定：'));
  assert.ok(amb.text.includes('com.example.Dup') && amb.text.includes('com.example.Dup2'));
  const fb = await call({ apps: ['Terminal'], reason: '禁止' });
  assert.equal(fb.text, 'Terminal 属于禁止操控的类别（终端类），无法申请。');
  assert.equal(fb.denied[0].reason, 'forbidden');
  assert.equal(env.requestEvents().length, 0, '找不到/歧义/禁止都不弹卡');
  const mixed = call({ apps: ['TextEdit', 'Terminal'], clipboard: true, browserProfile: true, reason: '混合' });
  await flush();
  const ev = env.requestEvents()[0];
  assert.deepEqual(ev.payload.items.map((i) => i.kind).sort(), ['app', 'app', 'browserProfile', 'clipboard']);
  const term = ev.payload.items.find((i) => i.name === 'Terminal');
  assert.equal(term.forbidden.category, 'terminal');
  assert.equal(term.forbidden.label, '终端类');
  assert.equal(term.forbidden && typeof term.forbidden.label, 'string');
  assert.deepEqual(Object.keys(ev.payload.items[0]).sort(), ['forbidden', 'id', 'kind', 'name']);
  await env.svc.respond(ev.payload.id, 'deny');
  await mixed;
  env.setGrants({ ...emptyGrantsStore(), apps: { 'com.apple.TextEdit': { name: 'TextEdit', grantedAt: null } }, clipboard: { granted: true, grantedAt: null } });
  env.events.length = 0;
  const al = await call({ apps: ['TextEdit'], clipboard: true, reason: '已获准' });
  assert.equal(al.text, '这些项目已获准，无需申请：TextEdit、读写剪贴板。');
  assert.deepEqual(al.granted, [
    { kind: 'app', id: 'com.apple.TextEdit', name: 'TextEdit', scope: 'always' },
    { kind: 'clipboard', id: 'clipboard', name: '读写剪贴板', scope: 'always' },
  ]);
  assert.equal(env.requestEvents().length, 0);
});

await check('A04-mode', '权限档:不打扰/规划直接拒绝不弹卡,文案照表', async () => {
  const env = makeEnv();
  const tok = env.issue('s1');
  env.setMode('s1', 'dontAsk');
  const r1 = await env.svc.handleRequest({ token: tok, body: { apps: ['TextEdit'], reason: 'x' } });
  assert.equal(r1.text, '当前为「不打扰」模式，不能申请新的授权。已获准的项目：无。如需操控其他应用，请告诉用户切换权限模式后再试。');
  assert.equal(r1.denied[0].reason, 'mode');
  assert.equal(env.requestEvents().length, 0);
  env.setMode('s1', 'plan');
  const r2 = await env.svc.handleRequest({ token: tok, body: { apps: ['TextEdit'], reason: 'x' } });
  assert.equal(r2.text, '当前为「规划」模式，不能申请新的授权。请在规划中写明需要操控的应用。');
  env.setMode('s1', 'default');
  env.svc.addSessionGrant('s1', { kind: 'app', id: 'com.example.Notes', name: 'Notes' });
  env.setMode('s1', 'dontAsk');
  const r3 = await env.svc.handleRequest({ token: tok, body: { apps: ['TextEdit'], reason: 'x' } });
  assert.ok(r3.text.includes('已获准的项目：Notes。'));
  env.setMode('s1', 'default');
  const p = env.svc.handleRequest({ token: tok, body: { apps: ['TextEdit'], reason: 'x' } });
  await flush();
  assert.equal(env.requestEvents().length, 1, '其余档位弹卡');
  await env.svc.respond(env.requestEvents()[0].payload.id, 'deny');
  await p;
});

await check('A04-queue', '同会话排队串行、expiresAt 为 null、拒绝后 30 秒冷却同批', async () => {
  const env = makeEnv();
  const tok = env.issue('s1');
  const call = (body) => env.svc.handleRequest({ token: tok, body });
  const p1 = call({ clipboard: true, reason: '队列一' });
  await flush();
  const e1 = env.requestEvents()[0];
  assert.ok(e1);
  assert.equal(e1.payload.expiresAt, null);
  const p2 = call({ browserProfile: true, reason: '队列二' });
  await flush();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(env.requestEvents().length, 1, '同一会话同时只显示一张卡');
  assert.equal(env.svc.listPending().length, 1);
  await env.svc.respond(e1.payload.id, 'deny');
  await flush();
  const e2 = env.requestEvents()[1];
  assert.ok(e2, '第一个结束后第二个应弹卡');
  assert.equal(e2.payload.expiresAt, null, '排队项激活后 expiresAt 同样为 null');
  await env.svc.respond(e2.payload.id, 'deny');
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.ok(r1.text.includes('用户拒绝了：读写剪贴板。'));
  assert.ok(r2.text.includes('用户拒绝了：使用已登录的浏览器（会带上你的登录状态）。'));
  assert.deepEqual(env.resolvedEvents().map((e) => e.payload.decision), ['deny', 'deny']);
  const before = env.requestEvents().length;
  const t0 = Date.now();
  const cool = await call({ clipboard: true, reason: '冷却中重复申请' });
  assert.ok(Date.now() - t0 < 200, '冷却直接返回不挂起');
  assert.equal(cool.text, '刚刚已拒绝过相同申请，请勿在 30 秒内重复申请。');
  assert.equal(env.requestEvents().length, before, '冷却期不弹卡');
  const other = call({ apps: ['TextEdit'], reason: '不同项目' });
  await flush();
  assert.equal(env.requestEvents().length, before + 1, '不同批次不受冷却');
  await env.svc.respond(env.requestEvents().at(-1).payload.id, 'deny');
  await other;
  env.clock.advance(30_000);
  const again = call({ clipboard: true, reason: '冷却结束' });
  await flush();
  assert.equal(env.requestEvents().length, before + 2, '30 秒后可再次弹卡');
  await env.svc.respond(env.requestEvents().at(-1).payload.id, 'deny');
  await again;
});

await check('A04-no-timeout', 'r358 无本地超时：推进 24 小时活动卡与排队项均不超时，随后点击正常结算', async () => {
  const env = makeEnv();
  const tok = env.issue('s1');
  const p1 = env.svc.handleRequest({ token: tok, body: { apps: ['TextEdit'], reason: '一' } });
  await flush();
  const p2 = env.svc.handleRequest({ token: tok, body: { clipboard: true, reason: '二' } });
  await flush();
  assert.equal(env.requestEvents().length, 1);
  assert.equal(env.clock.pending(), 0, '不注册本地超时定时器');
  env.clock.advance(24 * 60 * 60 * 1000);
  await flush();
  assert.equal(env.resolvedEvents().length, 0, '24 小时后仍不产生任何超时撤卡');
  assert.equal(env.svc.listPending().length, 1);
  assert.equal(env.svc.countPendingForSession('s1'), 2);
  await env.svc.respond(env.requestEvents()[0].payload.id, 'session', { grantToken: 'good-panel-token' });
  await flush();
  assert.equal(env.requestEvents().length, 2, '第一条结算后激活第二条排队卡');
  await env.svc.respond(env.requestEvents()[1].payload.id, 'deny');
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.granted[0].scope, 'session');
  assert.equal(r2.denied[0].reason, 'user');
  assert.equal(env.svc.listPending().length, 0);
});

await check('A04-session', '批准「只这个会话」:写内存、等重启完成、文本与结构、会话授权 API', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const env = makeEnv({ triggerRestart: () => gate });
  const tok = env.issue('s1');
  const p0 = env.svc.handleRequest({ token: tok, body: { apps: ['TextEdit'], reason: '会话内授权' } });
  await flush();
  const id = env.requestEvents()[0].payload.id;
  let responded = false;
  const rp = env.svc.respond(id, 'session', { grantToken: 'good-panel-token' }).then((v) => { responded = true; return v; });
  await flush();
  assert.equal(responded, false, '批准返回前须等重启完成');
  assert.deepEqual(env.calls.restart, [{ sid: 's1', opts: { reason: 'session-grant' } }]);
  assert.equal(env.svc.listPending().length, 0, '作答中卡片不再列为未决');
  release({ restarted: true });
  assert.deepEqual(await rp, { ok: true });
  const r0 = await p0;
  assert.equal(r0.text, '已获准：TextEdit（范围：只这个会话）。电脑操控运行时已按新授权重启，之前的 snapshot_id 与 element_token 已失效，请先重新读取窗口状态再操作。');
  assert.deepEqual(r0.granted, [{ kind: 'app', id: 'com.apple.TextEdit', name: 'TextEdit', scope: 'session' }]);
  assert.deepEqual(r0.denied, []);
  assert.deepEqual(env.svc.listSessionGrants('s1'), [{ itemId: 'com.apple.TextEdit', kind: 'app', id: 'com.apple.TextEdit', name: 'TextEdit' }]);
  const summary = env.svc.getSessionGrantSummary('s1');
  assert.deepEqual(summary, { apps: [{ id: 'com.apple.TextEdit', name: 'TextEdit' }], clipboard: false, browserProfile: false });
  const all = env.svc.listAllSessionGrants();
  assert.equal(all.length, 1);
  assert.equal(all[0].sessionId, 's1');
  assert.equal(all[0].sessionTitle, 'Title s1');
  assert.deepEqual(all[0].items, [{ itemId: 'com.apple.TextEdit', kind: 'app', id: 'com.apple.TextEdit', name: 'TextEdit' }]);
  assert.deepEqual(env.grants().apps, {}, '只这个会话不写 grants.json');
  const lg = await env.svc.handleListGrants({ token: tok });
  assert.deepEqual(lg.apps, [{ kind: 'app', id: 'com.apple.TextEdit', name: 'TextEdit', scope: 'session' }]);
  assert.equal(lg.clipboard, false);
  assert.equal(lg.screenScope, false);
  assert.deepEqual(lg.foreground, { granted: false, expiresAt: null });
  const again = await env.svc.handleRequest({ token: tok, body: { apps: ['TextEdit'], reason: '再申请' } });
  assert.equal(again.text, '这些项目已获准，无需申请：TextEdit。');
  const rev = env.svc.revokeSessionGrant('s1', 'com.apple.TextEdit');
  assert.ok(rev);
  assert.equal(env.svc.revokeSessionGrant('s1', 'com.apple.TextEdit'), null);
  assert.deepEqual(env.svc.listAllSessionGrants(), []);
});

await check('A04-always', '批准「以后都允许」含禁止项混合:只批可授权项、写 grants、restartAll、list_granted 一致', async () => {
  const env = makeEnv();
  const tok = env.issue('s1');
  const p = env.svc.handleRequest({ token: tok, body: { apps: ['TextEdit', 'Terminal'], clipboard: true, browserProfile: true, reason: '整理文档' } });
  await flush();
  const id = env.requestEvents()[0].payload.id;
  assert.deepEqual(await env.svc.respond(id, 'always', { grantToken: 'good-panel-token' }), { ok: true });
  const res = await p;
  const lines = res.text.split('\n');
  assert.equal(lines.length, 2);
  assert.ok(lines[0].startsWith('已获准：'));
  assert.ok(lines[0].includes('TextEdit') && lines[0].includes('读写剪贴板') && lines[0].includes('使用已登录的浏览器（会带上你的登录状态）'));
  assert.ok(lines[0].endsWith('（范围：以后都允许）。电脑操控运行时已按新授权重启，之前的 snapshot_id 与 element_token 已失效，请先重新读取窗口状态再操作。'));
  assert.ok(/^Terminal 属于禁止操控的类别（[^）]+），无法申请。$/.test(lines[1]));
  assert.ok(res.granted.some((g) => g.kind === 'app' && g.id === 'com.apple.TextEdit' && g.scope === 'always'));
  assert.ok(res.granted.some((g) => g.kind === 'clipboard' && g.scope === 'always'));
  assert.ok(res.granted.some((g) => g.kind === 'browserProfile' && g.scope === 'always'));
  assert.ok(!res.granted.some((g) => g.name === 'Terminal' || g.id === 'com.apple.Terminal'));
  assert.deepEqual(res.denied, [{ kind: 'app', id: 'com.apple.Terminal', name: 'Terminal', reason: 'forbidden' }]);
  assert.deepEqual(env.calls.restartAll, [{ reason: 'grant' }]);
  assert.ok(env.grants().apps['com.apple.TextEdit']);
  assert.equal(env.grants().clipboard.granted, true);
  assert.equal(env.grants().browserProfile.granted, true);
  assert.equal(env.grants().apps['com.apple.Terminal'], undefined);
  assert.deepEqual(env.svc.listAllSessionGrants(), [], '以后都不允许不写会话级存储');
  const lg = await env.svc.handleListGrants({ token: tok });
  assert.ok(lg.apps.some((a) => a.id === 'com.apple.TextEdit' && a.scope === 'always'));
  assert.equal(lg.clipboard, true);
  assert.equal(lg.browserProfile, true);
  assert.equal(lg.screenScope, false);
  assert.ok(env.logs.some((l) => l.includes('decision=always') && l.includes('app:com.apple.TextEdit')));
});

await check('A04-restartfail', '重启失败:授权已保存、模型 isError 文本照表、respond 仍 ok', async () => {
  const env = makeEnv({ triggerRestart: async () => { throw Object.assign(new Error('电脑操控运行时启动失败：boom'), { reason: 'boom' }); } });
  const tok = env.issue('s1');
  const p = env.svc.handleRequest({ token: tok, body: { apps: ['TextEdit'], reason: '失败' } });
  await flush();
  const id = env.requestEvents()[0].payload.id;
  assert.deepEqual(await env.svc.respond(id, 'session', { grantToken: 'good-panel-token' }), { ok: true });
  const res = await p;
  assert.equal(res.isError, true);
  assert.equal(res.text, '授权已保存，但电脑操控运行时重启失败：boom。请告诉用户到电脑操控面板点「重新检测」。');
  assert.ok(env.svc.listSessionGrants('s1').length === 1, '授权仍已保存');
  const env2 = makeEnv({ restartAll: async () => { throw new Error('电脑操控运行时启动失败：busy'); } });
  const tok2 = env2.issue('s2');
  const p2 = env2.svc.handleRequest({ token: tok2, body: { clipboard: true, reason: '失败2' } });
  await flush();
  await env2.svc.respond(env2.requestEvents()[0].payload.id, 'always', { grantToken: 'good-panel-token' });
  const res2 = await p2;
  assert.equal(res2.isError, true);
  assert.ok(res2.text.includes('电脑操控运行时重启失败：busy。'));
});

await check('A05-respond', 'respond 校验:400/403/404/409 与拒绝免凭证', async () => {
  const env = makeEnv();
  const tok = env.issue('s1');
  await assert.rejects(() => env.svc.respond('x', 'maybe'), (e) => e.status === 400 && e.code === 'CU_INVALID_ARGUMENT' && e.error === 'decision 必须是 session、always 或 deny。');
  await assert.rejects(() => env.svc.respond('no-such', 'deny'), (e) => e.status === 404 && e.code === 'CU_ACCESS_NOT_FOUND' && e.error === '这条申请已结束或不存在。');
  const p = env.svc.handleRequest({ token: tok, body: { apps: ['TextEdit'], reason: '作答' } });
  await flush();
  const id = env.requestEvents()[0].payload.id;
  await assert.rejects(() => env.svc.respond(id, 'session'), (e) => e.status === 403 && e.code === 'CU_GRANT_FORBIDDEN');
  await assert.rejects(() => env.svc.respond(id, 'always', { grantToken: 'bad' }), (e) => e.status === 403 && e.code === 'CU_GRANT_FORBIDDEN');
  env.state.enabled = false;
  await assert.rejects(() => env.svc.respond(id, 'deny'), (e) => e.status === 409 && e.code === 'CU_ACCESS_DISABLED' && e.error === '电脑操控已停用。');
  env.state.enabled = true;
  assert.deepEqual(await env.svc.respond(id, 'deny'), { ok: true });
  await p;
  await assert.rejects(() => env.svc.respond(id, 'deny'), (e) => e.status === 404);
});

await check('A05b', '批准写授权失败：恢复 active 永不超时，推进 24 小时后修复写盘可二次批准成功', async () => {
  let fail = true;
  const env = makeEnv({
    deps: {
      writeGrants: (next) => {
        if (fail) throw new Error('disk full');
        return next;
      },
    },
  });
  const tok = env.issue('s1');
  const p = env.svc.handleRequest({ token: tok, body: { apps: ['TextEdit'], reason: '写盘失败' } });
  await flush();
  const id = env.requestEvents()[0].payload.id;
  await assert.rejects(() => env.svc.respond(id, 'always', { grantToken: 'good-panel-token' }),
    (e) => e.status === 500 && e.code === 'CU_WRITE_FAILED' && e.error === '写授权文件失败。');
  assert.equal(env.svc.listPending().length, 1, '失败后卡片仍为未决');
  assert.equal(env.svc.listPending()[0].id, id);
  env.clock.advance(24 * 60 * 60 * 1000);
  await flush();
  assert.equal(env.resolvedEvents().length, 0, '推进 24 小时仍不超时');
  assert.equal(env.svc.listPending().length, 1);
  fail = false;
  assert.deepEqual(await env.svc.respond(id, 'always', { grantToken: 'good-panel-token' }), { ok: true });
  const r = await p;
  assert.equal(r.granted[0].scope, 'always');
  assert.equal(env.svc.listPending().length, 0);
});

await check('A05c-race-quota-and-abort', 'r358 resolving 占位/abort/五重复检/批量 skipActivateNext/inflightScans 预检/大小写归一/零惰性初始化', async () => {
  // 1) resolving 期间 signal.aborted 立即取消并唤醒队头，且随后 respond() 抛 404 CU_ACCESS_NOT_FOUND
  let releaseRestart;
  const restartGate = new Promise((r) => { releaseRestart = r; });
  const env1 = makeEnv({ triggerRestart: () => restartGate });
  const tok1 = env1.issue('Sess-Case');
  const ac1 = new AbortController();
  const p1 = env1.svc.handleRequest({ token: tok1, body: { apps: ['TextEdit'], reason: '一' }, signal: ac1.signal });
  await flush();
  const p2 = env1.svc.handleRequest({ token: tok1, body: { clipboard: true, reason: '二' } });
  await flush();
  const id1 = env1.requestEvents()[0].payload.id;
  // 大小写变体 listPending & countPendingForSession 命中同一会话
  assert.equal(env1.svc.listPending('sess-case').length, 1);
  assert.equal(env1.svc.countPendingForSession('SESS-CASE'), 2);
  const rp1 = env1.svc.respond(id1, 'session', { grantToken: 'good-panel-token' });
  await flush();
  // resolving 期间二次 respond 返 404
  await assert.rejects(() => env1.svc.respond(id1, 'deny'), (e) => e.status === 404 && e.code === 'CU_ACCESS_NOT_FOUND');
  // resolving 期间 signal 中止 → 立即 cancelled 并唤醒队头第 2 张
  ac1.abort();
  await flush();
  const r1 = await p1;
  assert.equal(r1.denied[0].reason, 'cancelled');
  assert.equal(env1.requestEvents().length, 2, 'resolving 中单卡断连须唤醒队头下一条');
  releaseRestart({ restarted: true });
  await assert.rejects(() => rp1, (e) => e.status === 404 && e.code === 'CU_ACCESS_NOT_FOUND', '异步返回见已结算须固定抛 404');
  // 批量取消全表含 resolving 传 skipActivateNext: true 绝不误弹队头
  const p3 = env1.svc.handleRequest({ token: tok1, body: { browserProfile: true, reason: '三' } });
  await flush();
  assert.equal(env1.svc.countPendingForSession('sess-case'), 2);
  const beforeEvs = env1.requestEvents().length;
  env1.svc.cancelRequestsForSession('SESS-CASE');
  const [r2, r3] = await Promise.all([p2, p3]);
  assert.equal(r2.denied[0].reason, 'cancelled');
  assert.equal(r3.denied[0].reason, 'cancelled');
  assert.equal(env1.requestEvents().length, beforeEvs, '批量取消绝不触发队头虚假弹出');
  // 取消不触发 30s 冷却：同批 clipboard 取消后立即可再次弹卡
  const pAfterCancel = env1.svc.handleRequest({ token: tok1, body: { clipboard: true, reason: '取消后立即可重申' } });
  await flush();
  assert.equal(env1.requestEvents().length, beforeEvs + 1, '取消后不得触发 30s 冷却，同批应立即重新弹卡');
  env1.svc.cancelRequestsForSession('sess-case');
  await pAfterCancel;

  // 2) resolving 写盘失败时 restoreActive：a) 单卡 signal/令牌失效唤醒队头；b) 停用/世代变化 skipActivateNext 不误弹队头
  {
    const acFail = new AbortController();
    const envSingle = makeEnv({
      deps: {
        writeGrants: () => { acFail.abort(); throw new Error('write fail'); },
      },
    });
    const tS = envSingle.issue('s-single');
    const ps1 = envSingle.svc.handleRequest({ token: tS, body: { apps: ['TextEdit'], reason: '1' }, signal: acFail.signal });
    await flush();
    const ps2 = envSingle.svc.handleRequest({ token: tS, body: { clipboard: true, reason: '2' } });
    await flush();
    await assert.rejects(() => envSingle.svc.respond(envSingle.requestEvents()[0].payload.id, 'always', { grantToken: 'good-panel-token' }), (e) => e.status === 500 && e.code === 'CU_WRITE_FAILED');
    assert.equal((await ps1).denied[0].reason, 'cancelled');
    assert.equal(envSingle.requestEvents().length, 2, '单卡断连写盘失败应唤醒队头');
    await envSingle.svc.respond(envSingle.requestEvents()[1].payload.id, 'deny');
    await ps2;
  }
  {
    let envDis;
    envDis = makeEnv({
      deps: {
        writeGrants: () => { envDis.state.enabled = false; throw new Error('write fail on disable'); },
      },
    });
    const tD = envDis.issue('s-dis');
    const pd1 = envDis.svc.handleRequest({ token: tD, body: { apps: ['TextEdit'], reason: '1' } });
    await flush();
    const pd2 = envDis.svc.handleRequest({ token: tD, body: { clipboard: true, reason: '2' } });
    await flush();
    await assert.rejects(() => envDis.svc.respond(envDis.requestEvents()[0].payload.id, 'always', { grantToken: 'good-panel-token' }), (e) => e.status === 500 && e.code === 'CU_WRITE_FAILED');
    assert.equal((await pd1).denied[0].reason, 'cancelled');
    assert.equal(envDis.requestEvents().length, 1, '停用导致 restoreActive 撤卡绝不误弹队头');
    envDis.svc.onComputerUseDisabled();
    await pd2;
  }

  // 3) 并发扫描 inflightScans 预检返 429 CU_ACCESS_QUEUE_FULL + 扫描期间 cancel 不入队不广播
  {
    let releaseScan;
    const scanGate = new Promise((r) => { releaseScan = r; });
    const envQ = makeEnv({ deps: { listInstalledApps: () => scanGate } });
    const tokQ = envQ.issue('s-quota');
    const inflightPs = [];
    for (let i = 0; i < cu.MAX_CU_ACCESS_QUEUE_PER_SESSION; i += 1) {
      inflightPs.push(envQ.svc.handleRequest({ token: tokQ, body: { clipboard: true, reason: `scan-${i}` } }));
    }
    await assert.rejects(
      () => envQ.svc.handleRequest({ token: tokQ, body: { clipboard: true, reason: 'overflow-17' } }),
      (e) => e.status === 429 && e.code === 'CU_ACCESS_QUEUE_FULL',
      '单会话 16 条扫描预占满时第 17 条须立即 429 CU_ACCESS_QUEUE_FULL',
    );
    // 扫描未结束时取消会话 → 世代变化导致扫描返回后四重复检直接取消、不入队不广播
    envQ.svc.handleSessionEnded('S-QUOTA');
    releaseScan(APPS);
    const scanRes = await Promise.all(inflightPs);
    assert.ok(scanRes.every((r) => r.denied.some((d) => d.reason === 'cancelled')), '扫描期间会话结束须全部取消');
    assert.equal(envQ.requestEvents().length, 0, '扫描期已取消不得入队或广播');
    assert.equal(envQ.svc.countPendingForSession('s-quota'), 0);
  }

  // 3b) 全局上限 64（4 会话 × 16 条 = 64 条全部未决，第 5 会话第 1 条返 429 CU_ACCESS_QUEUE_FULL）
  {
    const envG = makeEnv();
    const allPs = [];
    for (let s = 1; s <= 4; s += 1) {
      const tokS = envG.issue(`s-glob-${s}`);
      for (let i = 0; i < cu.MAX_CU_ACCESS_QUEUE_PER_SESSION; i += 1) {
        allPs.push(envG.svc.handleRequest({ token: tokS, body: { clipboard: true, reason: `g-${s}-${i}` } }));
      }
    }
    await flush();
    assert.equal(envG.svc.countAllPending(), cu.MAX_CU_ACCESS_PENDING_GLOBAL, '4 会话 × 16 条应全部保持未决（64 条）');
    const tok5 = envG.issue('s-glob-5');
    await assert.rejects(
      () => envG.svc.handleRequest({ token: tok5, body: { clipboard: true, reason: 'global-65' } }),
      (e) => e.status === 429 && e.code === 'CU_ACCESS_QUEUE_FULL',
      '全局第 65 条须立即 429 CU_ACCESS_QUEUE_FULL',
    );
    envG.svc.cancelAllAccessRequests();
    await Promise.all(allPs);
    assert.equal(envG.svc.countAllPending(), 0);
  }

  // 4) 零惰性初始化导出验证
  cu.setCuAccessServiceForTests(null);
  assert.equal(cu.pendingCuAccessCount('any-session'), 0);
  assert.equal(cu.shutdownCuAccessSync(), 0);
  assert.equal(cu.cleanupCuAccessForSession('any-session'), undefined);
  assert.equal(cu.cancelCuAccessForTurn('any-session'), undefined);
});

await check('A06-cancel', '卸载/会话结束/停止:未决申请 cancelled 收尾与广播、清空会话授权与冷却', async () => {
  const env = makeEnv();
  const tok = env.issue('s1');
  const p1 = env.svc.handleRequest({ token: tok, body: { apps: ['TextEdit'], reason: '卸载前' } });
  await flush();
  const p2 = env.svc.handleRequest({ token: tok, body: { clipboard: true, reason: '排队' } });
  await flush();
  env.svc.addSessionGrant('s1', [{ kind: 'app', id: 'com.example.Notes', name: 'Notes' }, { kind: 'clipboard' }]);
  env.svc.onComputerUseDisabled();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.text, '本次申请已取消。');
  assert.equal(r2.text, '本次申请已取消。');
  assert.equal(r1.denied[0].reason, 'cancelled');
  assert.equal(r2.denied[0].reason, 'cancelled');
  assert.deepEqual(env.svc.listPending(), []);
  assert.deepEqual(env.svc.listAllSessionGrants(), []);
  assert.equal(env.svc.getSessionGrantSummary('s1').clipboard, false);
  assert.equal(env.resolvedEvents().filter((e) => e.payload.decision === 'cancelled').length, 2);
  assert.ok(env.logs.some((l) => l.includes('decision=cancelled')));
  assert.equal(env.clock.pending(), 0, '取消后定时器清掉');
  const env2 = makeEnv();
  const tok2 = env2.issue('s2');
  env2.svc.addSessionGrant('s2', { kind: 'app', id: 'com.example.Notes', name: 'Notes' });
  const p3 = env2.svc.handleRequest({ token: tok2, body: { clipboard: true, reason: '停止回合' } });
  await flush();
  env2.svc.handleTurnStopped('s2');
  const r3 = await p3;
  assert.equal(r3.text, '本次申请已取消。');
  assert.equal(env2.svc.listSessionGrants('s2').length, 1, '停止回合不清会话授权');
  const p4 = env2.svc.handleRequest({ token: tok2, body: { clipboard: true, reason: '会话结束' } });
  await flush();
  env2.svc.handleSessionEnded('s2');
  await p4;
  assert.equal(env2.svc.listSessionGrants('s2').length, 0, '会话结束清会话授权');
});

await check('A07-grants', 'list_granted 生效授权并集、排除禁止项、screenScope/foreground 与停用拒绝', async () => {
  const future = new Date(2_000_000 + 60_000).toISOString();
  const env = makeEnv();
  const tok = env.issue('s1');
  env.setGrants({
    ...emptyGrantsStore(),
    screenScope: { granted: true, grantedAt: null },
    clipboard: { granted: true, grantedAt: null },
    foreground: { granted: true, grantedAt: null, expiresAt: future },
    apps: {
      'com.apple.TextEdit': { name: 'TextEdit', grantedAt: null },
      'com.apple.Terminal': { name: 'Terminal', grantedAt: null },
    },
  });
  env.svc.addSessionGrant('s1', [
    { kind: 'app', id: 'com.example.Notes', name: 'Notes' },
    { kind: 'app', id: 'com.apple.TextEdit', name: 'TextEdit 重复' },
    { kind: 'browserProfile' },
  ]);
  const view = await env.svc.handleListGrants({ token: tok });
  assert.deepEqual(view.apps.map((a) => [a.id, a.scope]), [['com.apple.TextEdit', 'always'], ['com.example.Notes', 'session']]);
  assert.equal(view.apps.some((a) => a.id === 'com.apple.Terminal'), false, '不含禁止项');
  assert.equal(view.clipboard, true);
  assert.equal(view.browserProfile, true);
  assert.equal(view.screenScope, true);
  assert.deepEqual(view.foreground, { granted: true, expiresAt: future });
  await assert.rejects(() => env.svc.handleListGrants({ token: 'bad' }), (e) => e.status === 401);
  env.state.enabled = false;
  await assert.rejects(() => env.svc.handleListGrants({ token: 'bad' }), (e) => e.status === 409 && e.code === 'CU_ACCESS_DISABLED');
});

await check('A08-apps', 'cu-apps:Info.plist 解析/应用目录扫描/候选文本', async () => {
  const tmp = fs.mkdtempSync(join(os.tmpdir(), 'cgui-r250-apps-'));
  try {
    const bundle = join(tmp, 'Demo.app', 'Contents');
    fs.mkdirSync(bundle, { recursive: true });
    fs.writeFileSync(join(bundle, 'Info.plist'), '<?xml version="1.0"?><dict><key>CFBundleIdentifier</key><string>com.example.Demo</string><key>CFBundleName</key><string>Demo Name &amp; Co</string></dict>');
    const list = appsMod.listInstalledApps({ platform: 'darwin', roots: [tmp], homedir: () => tmp });
    assert.deepEqual(list, [{ id: 'com.example.Demo', name: 'Demo Name & Co' }]);
    const m = appsMod.resolveMacAppInput('demo name & co', list);
    assert.equal(m.matches.length, 1);
    assert.equal(appsMod.resolveMacAppInput('com.example.Demo', list).byId, true);
    assert.equal(appsMod.resolveMacAppInput('Demo', list).matches.length, 0, '模糊不算');
    assert.equal(appsMod.formatAppCandidates(list), 'Demo Name & Co（com.example.Demo）');
    const win = appsMod.resolveWindowsApp('C:\\Program Files\\Demo\\demo.exe', { fileExists: () => true });
    assert.deepEqual(win, { ok: true, app: { id: 'C:\\Program Files\\Demo\\demo.exe', name: 'demo' } });
    assert.equal(appsMod.resolveWindowsApp('not-a-path').ok, false);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

function startAccessClient(envVars) {
  const script = join(ROOT, 'server', 'computer-use', 'access-server.js');
  const child = spawn(process.execPath, [script], { env: { ...process.env, ...envVars }, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  let seq = 0;
  let stderr = '';
  const pending = new Map();
  child.stderr.on('data', (c) => { stderr += c.toString(); });
  child.stdout.on('data', (c) => {
    buf += c.toString();
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      if (m.id !== undefined && pending.has(m.id)) {
        const p = pending.get(m.id);
        clearTimeout(p.timer);
        pending.delete(m.id);
        p.resolve(m);
      }
    }
  });
  const rpc = (method, params, timeoutMs = 8000) => new Promise((resolve, reject) => {
    seq += 1;
    const id = seq;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`rpc timeout ${method}; stderr=${stderr.slice(0, 200)}`)); }, timeoutMs);
    pending.set(id, { resolve, timer });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  return {
    child, rpc,
    get stderr() { return stderr; },
    async initialize() {
      const r = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'unit', version: '0' } });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      return r;
    },
    async listTools() { const r = await rpc('tools/list', {}); return (r.result && r.result.tools) || []; },
    async callTool(name, args, timeoutMs = 8000) { const r = await rpc('tools/call', { name, arguments: args }, timeoutMs); return r.result || r.error || r; },
    close() { try { child.kill('SIGTERM'); } catch { /* ignore */ } },
  };
}

await check('A09-access-server', 'access-server 握手/工具描述/参数校验/HTTP 错误映射/list_granted/不可达', async () => {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      seen.push({ method: req.method, url: req.url, token: req.headers['x-cgui-cu-access'], body });
      const json = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (req.url === '/api/computer-use/access/grants') {
        if (req.headers['x-cgui-cu-access'] === 'tok-disabled') return json(409, { ok: false, code: 'CU_ACCESS_DISABLED', error: '电脑操控已停用。' });
        return json(200, { apps: [{ kind: 'app', id: 'com.apple.TextEdit', name: 'TextEdit', scope: 'always' }], allApps: true, clipboard: true, browserProfile: false, screenScope: true, foreground: { granted: false, expiresAt: null } });
      }
      const reason = body && body.reason;
      if (reason === 'http401') return json(401, { ok: false, code: 'CU_ACCESS_TOKEN_INVALID', error: '访问令牌无效。' });
      if (reason === 'disabled') return json(409, { ok: false, code: 'CU_ACCESS_DISABLED', error: '电脑操控已停用。' });
      if (reason === 'gone') return json(409, { ok: false, code: 'CU_SESSION_GONE', error: '会话已结束。' });
      if (reason === 'bad') return json(400, { ok: false, code: 'CU_INVALID_ARGUMENT', error: '自定义错误' });
      if (reason === 'restartfail') return json(200, { ok: true, granted: [], denied: [], text: '授权已保存，但电脑操控运行时重启失败：boom。请告诉用户到电脑操控面板点「重新检测」。', isError: true });
      return json(200, { ok: true, granted: [{ kind: 'app', id: 'com.apple.TextEdit', name: 'TextEdit', scope: 'session' }], denied: [], text: '已获准：TextEdit（范围：只这个会话）。' });
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const base = `http://127.0.0.1:${port}/api`;
  const client = startAccessClient({ CCGUI_CU_ACCESS_URL: base, CCGUI_CU_ACCESS_TOKEN: 'tok-ok' });
  const disabledClient = startAccessClient({ CCGUI_CU_ACCESS_URL: base, CCGUI_CU_ACCESS_TOKEN: 'tok-disabled' });
  const deadClient = startAccessClient({ CCGUI_CU_ACCESS_URL: 'http://127.0.0.1:1/api', CCGUI_CU_ACCESS_TOKEN: 'x' });
  try {
    const init = await client.initialize();
    assert.equal(init.result.serverInfo.name, 'ccgui-cu-access');
    const tools = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ['list_granted', 'request_access']);
    const desc = tools.map((t) => `${t.name}:${t.description || ''}`).join('\n');
    for (const word of ['get_desktop_state', '整屏', '面板', 'screenScope']) assert.ok(desc.includes(word), `描述应含 ${word}`);
    const noItems = await client.callTool('request_access', { reason: '缺申请项' });
    assert.equal(noItems.isError, true);
    assert.equal(noItems.content[0].text, '至少要申请一个应用、剪贴板或浏览器。');
    for (const reason of [undefined, '', 'x'.repeat(501), 123]) {
      const r = await client.callTool('request_access', { apps: ['TextEdit'], ...(reason === undefined ? {} : { reason }) });
      assert.equal(r.isError, true);
      assert.equal(r.content[0].text, 'reason 必须是不超过 500 字的文本。');
    }
    assert.equal(seen.length, 0, '本地参数校验不应请求后端');
    const ok = await client.callTool('request_access', { apps: ['TextEdit'], clipboard: true, reason: '正常', screenScope: true, screen: true });
    assert.equal(ok.isError, undefined);
    assert.equal(ok.content[0].text, '已获准：TextEdit（范围：只这个会话）。');
    assert.deepEqual(ok.structuredContent, { granted: [{ kind: 'app', id: 'com.apple.TextEdit', name: 'TextEdit', scope: 'session' }], denied: [] });
    const sent = seen.at(-1);
    assert.equal(sent.token, 'tok-ok');
    assert.equal(sent.url, '/api/computer-use/access/request');
    assert.deepEqual(Object.keys(sent.body).sort(), ['apps', 'browserProfile', 'clipboard', 'reason']);
    assert.equal('screenScope' in sent.body || 'screen' in sent.body, false, '多余字段忽略');
    const mapCases = [['http401', '访问令牌无效。'], ['disabled', '电脑操控已停用，本次申请无效。'], ['gone', '会话已结束。'], ['bad', '自定义错误']];
    for (const [reason, text] of mapCases) {
      const r = await client.callTool('request_access', { apps: ['TextEdit'], reason });
      assert.equal(r.isError, true, `${reason} 应 isError`);
      assert.equal(r.content[0].text, text);
    }
    const rf = await client.callTool('request_access', { apps: ['TextEdit'], reason: 'restartfail' });
    assert.equal(rf.isError, true);
    assert.ok(rf.content[0].text.startsWith('授权已保存，但电脑操控运行时重启失败：'));
    assert.ok(rf.structuredContent);
    const lg = await client.callTool('list_granted', {});
    const view = { apps: [{ kind: 'app', id: 'com.apple.TextEdit', name: 'TextEdit', scope: 'always' }], allApps: true, clipboard: true, browserProfile: false, disableBrowserTools: false, screenScope: true, foreground: { granted: false, expiresAt: null } };
    assert.equal(lg.content[0].text, JSON.stringify(view));
    assert.deepEqual(lg.structuredContent, view);
    await disabledClient.initialize();
    const dl = await disabledClient.callTool('list_granted', {});
    assert.equal(dl.isError, true);
    assert.equal(dl.content[0].text, '电脑操控已停用。');
    const t0 = Date.now();
    await deadClient.initialize();
    const unreachable = await deadClient.callTool('list_granted', {}, 5000);
    assert.equal(unreachable.isError, true);
    assert.ok(unreachable.content[0].text.includes('无法连接电脑操控后端'));
    assert.ok(Date.now() - t0 < 3000, '后端不可达应快速返回');
  } finally {
    client.close(); disabledClient.close(); deadClient.close();
    await new Promise((r) => srv.close(r));
  }
});

await check('A10-security', '确认卡清洗(理由/应用名)、pending 按会话过滤、win32 真实路径身份命中禁止名单', async () => {
  const env = makeEnv();
  const tok = env.issue('s1');
  const bidi = String.fromCharCode(0x202e);
  const zwsp = String.fromCharCode(0x200b);
  const reason = `读取${bidi}文件\n\n${zwsp}内容\t${'长'.repeat(260)}`;
  const p = env.svc.handleRequest({ token: tok, body: { apps: ['TextEdit'], reason } });
  await new Promise((r) => setTimeout(r, 0));
  const ev = env.requestEvents()[0];
  assert.ok(ev.payload.reason.startsWith('读取文件 内容 长'));
  assert.equal(ev.payload.reason.includes(bidi), false);
  assert.equal(ev.payload.reason.includes(zwsp), false);
  assert.equal(ev.payload.reason.includes('\n'), false);
  assert.ok(Array.from(ev.payload.reason).length <= 501);
  const pend = env.svc.listPending('s1');
  assert.equal(pend.length, 1);
  assert.equal(pend[0].reason, ev.payload.reason, 'pending 返回清洗后的理由');
  assert.deepEqual(env.svc.listPending('other'), [], '按会话过滤');
  assert.equal(env.svc.listPending().length, 1);
  await env.svc.respond(ev.payload.id, 'deny');
  await p;

  const env2 = makeEnv({ apps: [{ id: 'com.example.Weird', name: `We${bidi}ird\nName` }] });
  const tok2 = env2.issue('s2');
  const p2 = env2.svc.handleRequest({ token: tok2, body: { apps: ['com.example.Weird'], reason: '正常理由' } });
  await new Promise((r) => setTimeout(r, 0));
  const ev2 = env2.requestEvents()[0];
  assert.equal(ev2.payload.reason, '正常理由', '正常文本清洗后不变');
  assert.equal(ev2.payload.items[0].name, 'Weird Name');
  await env2.svc.respond(ev2.payload.id, 'deny');
  await p2;

  const winEnv = makeEnv({
    deps: {
      platform: 'win32', fileExists: () => true,
      realpath: (input) => (input === 'C:\\PROGRA~1\\x\\cmd.exe' ? '\\\\?\\C:\\Program Files\\x\\cmd.exe' : input),
    },
  });
  const wtok = winEnv.issue('w1');
  const wres = await winEnv.svc.handleRequest({ token: wtok, body: { apps: ['C:\\PROGRA~1\\x\\cmd.exe'], reason: '终端' } });
  assert.equal(wres.denied[0].reason, 'forbidden', '8.3 短名解析为真实路径后命中禁止类');
  assert.ok(wres.text.includes('禁止操控'));
});

await check('A11-allapps-portable', 'allApps=true 仅短路已扫描清单应用,便携软件完整路径走正常申请不死锁,dontAsk 文案体现全部普通桌面应用', async () => {
  const winEnv = makeEnv({
    apps: [{ id: 'C:\\Apps\\Installed.exe', name: 'Installed' }],
    deps: {
      platform: 'win32',
      fileExists: () => true,
      realpath: (p) => p,
    },
  });
  winEnv.setGrants({
    ...emptyGrantsStore(),
    allApps: { granted: true, grantedAt: '2026-06-01T00:00:00.000Z' },
  });
  const tok = winEnv.issue('w-all');

  // 已在 installedApps 中的普通应用 → 直接短路为已获准
  const rInstalled = await winEnv.svc.handleRequest({
    token: tok,
    body: { apps: ['C:\\Apps\\Installed.exe'], reason: '已安装应用' },
  });
  assert.equal(rInstalled.granted.length, 1);
  assert.equal(rInstalled.granted[0].id, 'C:\\Apps\\Installed.exe');
  assert.equal(winEnv.requestEvents().length, 0, '已扫描普通应用不应弹确认卡');

  // 不在 installedApps 中的绿色便携软件 → 不短路,走正常确认卡并写入 grants.apps
  const pPortable = winEnv.svc.handleRequest({
    token: tok,
    body: { apps: ['D:\\Portable\\tool.exe'], reason: '绿色便携工具' },
  });
  await new Promise((r) => setTimeout(r, 0));
  const ev = winEnv.requestEvents()[0];
  assert.ok(ev, '清单外便携软件必须走确认卡,不能误短路');
  assert.equal(ev.payload.items[0].id, 'D:\\Portable\\tool.exe');
  await winEnv.svc.respond(ev.payload.id, 'always', { grantToken: 'good-panel-token' });
  const rPortable = await pPortable;
  assert.equal(rPortable.granted[0].id, 'D:\\Portable\\tool.exe');
  assert.ok(winEnv.grants().apps['D:\\Portable\\tool.exe'], '批准后写入 grants.apps');

  // dontAsk 模式文案体现「全部普通桌面应用」
  winEnv.modes.set('w-dont', 'dontAsk');
  const tokDont = winEnv.issue('w-dont');
  const rDont = await winEnv.svc.handleRequest({
    token: tokDont,
    body: { apps: ['D:\\Portable\\other.exe'], reason: '另一便携软件' },
  });
  assert.equal(rDont.denied[0].reason, 'mode');
  assert.ok(rDont.text.includes('全部普通桌面应用'), `dontAsk 应含全部普通桌面应用: ${rDont.text}`);
});

await check('A12-access-server-r358', 'access-server: UTF-8 多字节 Content-Length、notifications/cancelled 类型隔离与禁回写、stdin 关闭 <=2s 退出', async () => {
  const held = new Map();
  let closedCount = 0;
  const receivedBodies = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      receivedBodies.push(body);
      if (body?.reason?.startsWith('hold:')) {
        const tag = body.reason.slice(5);
        held.set(tag, res);
        res.on('close', () => {
          if (!res.writableEnded) {
            closedCount += 1;
            held.delete(tag);
          }
        });
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, granted: [], denied: [], text: `收到:${body?.reason || ''}` }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const base = `http://127.0.0.1:${port}/api`;
  const script = join(ROOT, 'server', 'computer-use', 'access-server.js');
  const child = spawn(process.execPath, [script], {
    env: { ...process.env, CCGUI_CU_ACCESS_URL: base, CCGUI_CU_ACCESS_TOKEN: 'tok-r358' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const lines = [];
  let buf = '';
  child.stdout.on('data', (c) => {
    buf += c.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const l = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (l) { try { lines.push(JSON.parse(l)); } catch {} }
    }
  });
  const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
  const waitCond = async (fn, ms = 3000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (fn()) return true;
      await new Promise((r) => setTimeout(r, 20));
    }
    return false;
  };
  try {
    // 1) 多字节中文 + emoji UTF-8 Content-Length 完整无截断
    const utf8Reason = '中文多字节测试🚀✨——完整传输校验'.repeat(5);
    send({ jsonrpc: '2.0', id: 100, method: 'tools/call', params: { name: 'request_access', arguments: { clipboard: true, reason: utf8Reason } } });
    assert.ok(await waitCond(() => lines.some((m) => m.id === 100)), '应完整收到多字节中文响应');
    assert.equal(receivedBodies[0].reason, utf8Reason);

    // 2) 同时挂起 number id=1 与 string id="1"，发畸形取消与 string "1" 取消 → 仅取消 "1" 且禁回写 stdout，数字 1 不受影响
    send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'request_access', arguments: { clipboard: true, reason: 'hold:num1' } } });
    send({ jsonrpc: '2.0', id: '1', method: 'tools/call', params: { name: 'request_access', arguments: { clipboard: true, reason: 'hold:str1' } } });
    assert.ok(await waitCond(() => held.has('num1') && held.has('str1')), '两条挂起请求均应到达后端');
    // 缺 requestId / 非法类型取消通知不误杀
    send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: {} });
    send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: null } });
    send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: true } });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(closedCount, 0, '畸形取消通知不得误杀在途连接');
    // 精准取消 string "1"
    send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: '1' } });
    assert.ok(await waitCond(() => !held.has('str1') && closedCount === 1), '取消 string "1" 应断开对应后端连接');
    assert.equal(held.has('num1'), true, '数字 id=1 不得被 string "1" 误杀');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(lines.some((m) => m.id === '1'), false, '已取消调用严禁向 stdout 回写 JSON-RPC 响应');
    // 放行数字 id=1
    const resNum1 = held.get('num1');
    resNum1.writeHead(200, { 'content-type': 'application/json' });
    resNum1.end(JSON.stringify({ ok: true, granted: [], denied: [], text: 'num1-ok' }));
    assert.ok(await waitCond(() => lines.some((m) => m.id === 1)), '数字 id=1 应正常返回');

    // 2b) 并发同 id=77 的两条 request_access：一次 notifications/cancelled 须全部中止，不得覆写丢失前一条
    send({ jsonrpc: '2.0', id: 77, method: 'tools/call', params: { name: 'request_access', arguments: { clipboard: true, reason: 'hold:dupA' } } });
    send({ jsonrpc: '2.0', id: 77, method: 'tools/call', params: { name: 'request_access', arguments: { clipboard: true, reason: 'hold:dupB' } } });
    assert.ok(await waitCond(() => held.has('dupA') && held.has('dupB')), '同 id=77 的两条并发请求均应到达后端');
    send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 77 } });
    assert.ok(await waitCond(() => !held.has('dupA') && !held.has('dupB')), '同 id=77 取消须同时中止两条并发连接不逃逸');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(lines.some((m) => m.id === 77), false, '同 id=77 已取消两条均不得回写 stdout');

    // 3) 同时挂起合法 id=2 与非法对象型 id={} 后关闭 stdin → activeEntries 全量中止、关停后忽略同批后续新行，并在 <=2s 内退出码 0
    send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'request_access', arguments: { clipboard: true, reason: 'hold:eof' } } });
    send({ jsonrpc: '2.0', id: { bad: true }, method: 'tools/call', params: { name: 'request_access', arguments: { clipboard: true, reason: 'hold:badid' } } });
    assert.ok(await waitCond(() => held.has('eof') && held.has('badid')), 'hold:eof 与 hold:badid 均应到达后端');
    const tClose = Date.now();
    const exitP = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
    child.stdin.end();
    const exitCode = await exitP;
    const elapsed = Date.now() - tClose;
    assert.equal(exitCode, 0, 'stdin 关闭应以退出码 0 干净退出');
    assert.ok(elapsed < 2000, `stdin 关闭应在 <=2s 内退出，实际 ${elapsed}ms`);
    assert.ok(await waitCond(() => !held.has('eof') && !held.has('badid')), 'stdin 关闭应同步断开全部在途连接（含非法 id）');
  } finally {
    try { child.kill('SIGKILL'); } catch {}
    for (const r of held.values()) { try { r.destroy(); } catch {} }
    await new Promise((r) => srv.close(r));
  }
});

console.log(`${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
setTimeout(() => process.exit(process.exitCode), 100).unref();
