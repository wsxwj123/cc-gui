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

await check('A02-1', 'WS 载荷字段/items 形状/pending/expiresAt 约 10 分钟', async () => {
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
  assert.equal(Date.parse(ev.payload.expiresAt) - env.clock.now(), 600_000);
  const pend = env.svc.listPending();
  assert.equal(pend.length, 1);
  assert.equal(pend[0].id, ev.payload.id);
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

await check('A04-queue', '同会话排队串行、共用 10 分钟窗口、拒绝后 30 秒冷却同批', async () => {
  const env = makeEnv();
  const tok = env.issue('s1');
  const call = (body) => env.svc.handleRequest({ token: tok, body });
  const p1 = call({ clipboard: true, reason: '队列一' });
  await flush();
  const e1 = env.requestEvents()[0];
  assert.ok(e1);
  const p2 = call({ browserProfile: true, reason: '队列二' });
  await flush();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(env.requestEvents().length, 1, '同一会话同时只显示一张卡');
  assert.equal(env.svc.listPending().length, 1);
  await env.svc.respond(e1.payload.id, 'deny');
  await flush();
  const e2 = env.requestEvents()[1];
  assert.ok(e2, '第一个结束后第二个应弹卡');
  assert.ok(Date.parse(e2.payload.expiresAt) <= Date.parse(e1.payload.expiresAt), '排队共用窗口');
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

await check('A04-timeout', '10 分钟从入队计时:活动卡与排队项都按时超时不弹第二张卡', async () => {
  const env = makeEnv();
  const tok = env.issue('s1');
  const p1 = env.svc.handleRequest({ token: tok, body: { apps: ['TextEdit'], reason: '一' } });
  await flush();
  const p2 = env.svc.handleRequest({ token: tok, body: { clipboard: true, reason: '二' } });
  await flush();
  assert.equal(env.requestEvents().length, 1);
  env.clock.advance(599_999);
  await flush();
  assert.equal(env.resolvedEvents().length, 0);
  env.clock.advance(1);
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.text, '用户未在 10 分钟内答复，本次申请按拒绝处理。');
  assert.equal(r2.text, '用户未在 10 分钟内答复，本次申请按拒绝处理。');
  assert.equal(r1.denied[0].reason, 'timeout');
  assert.equal(r2.denied[0].reason, 'timeout');
  assert.equal(env.requestEvents().length, 1, '排队项超时也不弹卡');
  assert.equal(env.resolvedEvents().filter((e) => e.payload.decision === 'timeout').length, 2);
  assert.equal(env.svc.listPending().length, 0);
  assert.ok(env.logs.some((l) => l.includes('decision=timeout')));
  const cool = await env.svc.handleRequest({ token: tok, body: { clipboard: true, reason: '超时冷却' } });
  assert.equal(cool.text, '刚刚已拒绝过相同申请，请勿在 30 秒内重复申请。');
  env.clock.advance(30_000);
  const p3 = env.svc.handleRequest({ token: tok, body: { clipboard: true, reason: '冷却完' } });
  await flush();
  assert.equal(env.requestEvents().length, 2);
  await env.svc.respond(env.requestEvents()[1].payload.id, 'deny');
  await p3;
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

await check('A05b', '批准写授权失败:恢复 active 并重建超时定时器,超时后同会话可继续申请', async () => {
  let fail = true;
  const env = makeEnv({ deps: { writeGrants: () => { if (fail) throw new Error('disk full'); } } });
  const tok = env.issue('s1');
  const p = env.svc.handleRequest({ token: tok, body: { apps: ['TextEdit'], reason: '写盘失败' } });
  await flush();
  const id = env.requestEvents()[0].payload.id;
  assert.equal(env.clock.pending(), 1);
  await assert.rejects(() => env.svc.respond(id, 'always', { grantToken: 'good-panel-token' }),
    (e) => e.status === 500 && e.code === 'CU_WRITE_FAILED' && e.error === '写授权文件失败。');
  assert.equal(env.svc.listPending().length, 1, '失败后卡片仍为未决');
  assert.equal(env.svc.listPending()[0].id, id);
  assert.equal(env.clock.pending(), 1, '超时定时器已重建');
  env.clock.advance(599_999);
  await flush();
  assert.equal(env.resolvedEvents().length, 0, '未到点仍挂起');
  env.clock.advance(1);
  const r = await p;
  assert.equal(r.denied[0].reason, 'timeout');
  assert.equal(r.text, '用户未在 10 分钟内答复，本次申请按拒绝处理。');
  assert.equal(env.svc.listPending().length, 0);
  assert.equal(env.clock.pending(), 0);
  fail = false;
  env.clock.advance(30_001);
  const p3 = env.svc.handleRequest({ token: tok, body: { clipboard: true, reason: '超时后继续' } });
  await flush();
  assert.equal(env.requestEvents().length, 2, '超时后同会话新申请可再次弹卡');
  await env.svc.respond(env.requestEvents()[1].payload.id, 'deny');
  await p3;
});

await check('A05c', '批准写授权时已到期:恢复后立即按 timeout 收尾,不挂起', async () => {
  let env;
  env = makeEnv({ deps: { writeGrants: () => { env.clock.advance(600_000); throw new Error('late fail'); } } });
  const tok = env.issue('s1');
  const p = env.svc.handleRequest({ token: tok, body: { clipboard: true, reason: '到期失败' } });
  await flush();
  const id = env.requestEvents()[0].payload.id;
  await assert.rejects(() => env.svc.respond(id, 'always', { grantToken: 'good-panel-token' }),
    (e) => e.status === 500 && e.code === 'CU_WRITE_FAILED');
  const r = await p;
  assert.equal(r.denied[0].reason, 'timeout');
  assert.equal(env.svc.listPending().length, 0);
  assert.equal(env.clock.pending(), 0);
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

console.log(`${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
setTimeout(() => process.exit(process.exitCode), 100).unref();
