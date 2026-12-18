// r250 确认卡通道:access-server 工具、请求校验、WS 载荷、批准/拒绝范围、排队与冷却。
import { test, expect } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { startSession, startAccessServer, parseMcpFromArgv, wsEvents, manifest, waitFor, sleep, uniq } from './helpers/backend.mjs';
import { seedWorkspace } from './helpers/fixtures.mjs';
import { api, resetMain, enableMain, expectError, mainToken, shortId } from './helpers/common.mjs';

const plOf = (e) => (e && e.payload) || e;
const DENY_TAIL = '不要再次申请这些项目，也不要换用其他工具绕过；请告诉用户你需要什么，或改用不需要这些项目的做法。';

async function liveAccess(tag) {
  await resetMain();
  await enableMain();
  const ctx = seedWorkspace(uniq(`acc-${tag}-`));
  const sess = await startSession('http://127.0.0.1:7841', ctx.cwd, { root: manifest().dataRoot });
  expect(sess.status, '前置:会话应能启动').toBe(200);
  const sp = sess.spawn || await waitFor(async () => (await import('./helpers/backend.mjs')).spawnRecords(manifest().dataRoot).filter((r) => r.kind === 'session' && r.cwd === ctx.cwd).pop(), 10_000, 200);
  expect(sp, '前置:假命令行应有启动记录').toBeTruthy();
  const mcp = parseMcpFromArgv(sp.argv);
  const aenv = mcp?.mcpServers?.['ccgui-cu-access']?.env || {};
  expect(aenv.CCGUI_CU_ACCESS_TOKEN, '前置:access-server 环境里应有令牌').toBeTruthy();
  const access = startAccessServer({ HOME: manifest().home, ...aenv });
  await access.initialize();
  return { ctx, sid: sp.sid, sp, aenv, access };
}

test('A01 access-server 工具面与参数校验:工具描述、isError 文案与 HTTP 401/400 错误契约', async () => {
  const { aenv, access } = await liveAccess('a01');
  try {
    const tools = await access.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual(['list_granted', 'request_access']);
    const desc = tools.map((t) => `${t.name}:${t.description || ''}`).join('\n');
    expect(desc).toContain('get_desktop_state');
    expect(desc).toContain('整屏');
    expect(desc).toContain('面板');
    expect(desc).toContain('screenScope');
    const noItems = await access.callTool('request_access', { reason: '缺申请项' });
    expect(noItems.isError).toBe(true);
    expect(noItems.content?.[0]?.text).toBe('至少要申请一个应用、剪贴板或浏览器。');
    for (const reason of [undefined, '', 'x'.repeat(501), 123]) {
      const r = await access.callTool('request_access', { apps: ['TextEdit'], ...(reason === undefined ? {} : { reason }) });
      expect(r.isError, `reason=${String(reason).slice(0, 10)} 应报参数错误`).toBe(true);
      expect(r.content?.[0]?.text).toBe('reason 必须是不超过 500 字的文本。');
    }
    const badToken = await api('POST', '/computer-use/access/request', { apps: ['TextEdit'], reason: '令牌不对' }, { accessToken: 'definitely-wrong-token' });
    expectError(badToken, 401, 'CU_ACCESS_TOKEN_INVALID', '访问令牌无效。');
    const tok = aenv.CCGUI_CU_ACCESS_TOKEN;
    expectError(await api('POST', '/computer-use/access/request', { reason: '没有申请项' }, { accessToken: tok }), 400, 'CU_INVALID_ARGUMENT', '至少要申请一个应用、剪贴板或浏览器。');
    expectError(await api('POST', '/computer-use/access/request', { apps: ['TextEdit'], reason: '' }, { accessToken: tok }), 400, 'CU_INVALID_ARGUMENT', 'reason 必须是不超过 500 字的文本。');
  } finally { access.close(); }
});

test('A02 申请→WS 载荷与 pending→拒绝返回文本与事件;找不到/禁止项不弹卡;审计日志', async () => {
  const { sid, access } = await liveAccess('a02');
  const ws = wsEvents('http://127.0.0.1:7841');
  try {
    await ws.ready;
    const p = access.callTool('request_access', { apps: ['TextEdit'], reason: '整理 TextEdit 文档' }, 30_000);
    const ev = await ws.waitFor((e) => e.type === 'cu:access-request' && plOf(e)?.reason === '整理 TextEdit 文档', 10_000);
    expect(ev, '应推送 cu:access-request').toBeTruthy();
    const pl = plOf(ev);
    expect(Object.keys(pl).sort()).toEqual(['expiresAt', 'id', 'items', 'reason', 'sessionId', 'sessionTitle']);
    expect(pl.sessionId).toBe(sid);
    expect(typeof pl.sessionTitle).toBe('string');
    expect(pl.items).toEqual([{ kind: 'app', id: 'com.apple.TextEdit', name: 'TextEdit', forbidden: null }]);
    const expMs = Date.parse(pl.expiresAt);
    expect(expMs - Date.now() > 540_000 && expMs - Date.now() < 620_000, 'expiresAt 应约 10 分钟后').toBe(true);
    const pending = await api('GET', '/computer-use/access/pending');
    expect(pending.status).toBe(200);
    expect(pending.body.requests.find((r) => r.id === pl.id)).toBeTruthy();
    expectError(await api('POST', `/computer-use/access/respond/${pl.id}`, { decision: 'maybe' }), 400, 'CU_INVALID_ARGUMENT', 'decision 必须是 session、always 或 deny。');
    expectError(await api('POST', `/computer-use/access/respond/${pl.id}`, { decision: 'session' }), 403, 'CU_GRANT_FORBIDDEN');
    expectError(await api('POST', '/computer-use/access/respond/no-such-request', { decision: 'deny' }), 404, 'CU_ACCESS_NOT_FOUND', '这条申请已结束或不存在。');
    const ok = await api('POST', `/computer-use/access/respond/${pl.id}`, { decision: 'deny' });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ ok: true });
    const res = await p;
    expect(res.isError).not.toBe(true);
    expect(res.content?.[0]?.text).toBe(`用户拒绝了：TextEdit。${DENY_TAIL}`);
    expect(res.structuredContent?.granted).toEqual([]);
    expect(res.structuredContent?.denied).toEqual([{ kind: 'app', id: 'com.apple.TextEdit', name: 'TextEdit', reason: 'user' }]);
    const resolved = await ws.waitFor((e) => e.type === 'cu:access-resolved' && plOf(e)?.id === pl.id, 5_000);
    expect(plOf(resolved)?.decision).toBe('deny');
    const countBefore = ws.events.filter((e) => e.type === 'cu:access-request').length;
    const nf = await access.callTool('request_access', { apps: ['R250不存在的应用'], reason: '找不到' }, 15_000);
    expect(nf.content?.[0]?.text).toBe('找不到名为「R250不存在的应用」的应用。请改用 bundle id（macOS）或可执行文件完整路径（Windows）重新申请。');
    expect(nf.structuredContent?.denied?.[0]?.reason).toBe('not_found');
    const fb = await access.callTool('request_access', { apps: ['Terminal'], reason: '禁止项' }, 15_000);
    expect(fb.content?.[0]?.text).toMatch(/^Terminal 属于禁止操控的类别（[^）]+），无法申请。$/);
    expect(fb.structuredContent?.denied?.[0]?.reason).toBe('forbidden');
    await sleep(400);
    expect(ws.events.filter((e) => e.type === 'cu:access-request').length, '找不到/禁止项都不弹卡').toBe(countBefore);
    const log = fs.readFileSync(path.join(manifest().dataRoot, 'server.log'), 'utf8');
    expect(log).toContain(`[cu-access] session=${shortId(sid)} decision=deny items=app:com.apple.TextEdit`);
  } finally { ws.close(); access.close(); }
});

test('A03 批准「以后都允许」含禁止项混合:只批可授权项、文本按表顺序、grants 与 list_granted 一致', async () => {
  const { access } = await liveAccess('a03');
  const tok = await mainToken();
  try {
    const call = access.callTool('request_access', { apps: ['TextEdit', 'Terminal'], clipboard: true, browserProfile: true, reason: '整理文档' }, 60_000);
    const pl = await waitFor(async () => { const r = await api('GET', '/computer-use/access/pending'); return r.body?.requests?.[0] || null; }, 10_000, 150);
    expect(pl, '应出现未决申请').toBeTruthy();
    expect(pl.items.map((i) => i.kind).sort()).toEqual(['app', 'app', 'browserProfile', 'clipboard']);
    const term = pl.items.find((i) => i.kind === 'app' && i.name === 'Terminal');
    expect(term?.forbidden && typeof term.forbidden.category === 'string' && term.forbidden.label.length > 0).toBe(true);
    const ok = await api('POST', `/computer-use/access/respond/${pl.id}`, { decision: 'always' }, { token: tok });
    expect(ok.status).toBe(200);
    const res = await call;
    expect(res.isError).not.toBe(true);
    const text = res.content?.[0]?.text || '';
    const lines = text.split('\n');
    expect(lines.length, '批准与禁止两段用换行连接').toBe(2);
    expect(lines[0].startsWith('已获准：')).toBe(true);
    expect(lines[0]).toContain('TextEdit');
    expect(lines[0]).toContain('读写剪贴板');
    expect(lines[0]).toContain('使用已登录的浏览器（会带上你的登录状态）');
    expect(lines[0].endsWith('（范围：以后都允许）。电脑操控运行时已按新授权重启，之前的 snapshot_id 与 element_token 已失效，请先重新读取窗口状态再操作。')).toBe(true);
    expect(lines[1]).toMatch(/^Terminal 属于禁止操控的类别（[^）]+），无法申请。$/);
    const sc = res.structuredContent || {};
    expect(sc.granted).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'app', id: 'com.apple.TextEdit', name: 'TextEdit', scope: 'always' }),
      expect.objectContaining({ kind: 'clipboard', scope: 'always' }),
      expect.objectContaining({ kind: 'browserProfile', scope: 'always' }),
    ]));
    expect(sc.granted.some((g) => g.name === 'Terminal' || g.id === 'com.apple.Terminal')).toBe(false);
    expect(sc.denied).toEqual([expect.objectContaining({ kind: 'app', name: 'Terminal', reason: 'forbidden' })]);
    const g = (await api('GET', '/computer-use/grants')).body;
    expect(g.apps.map((a) => a.bundleId)).toContain('com.apple.TextEdit');
    expect(g.clipboard).toBe(true);
    expect(g.browserProfile).toBe(true);
    expect(g.screenScope).toBe(false);
    expect((g.sessionGrants || []).flatMap((s) => s.items || []).some((it) => it.id === 'com.apple.TextEdit')).toBe(false);
    const lg = await access.callTool('list_granted', {});
    const lsc = lg.structuredContent || {};
    expect(lsc).toMatchObject({ clipboard: true, browserProfile: true, screenScope: false, foreground: { granted: false, expiresAt: null } });
    expect(lsc.apps).toEqual(expect.arrayContaining([{ kind: 'app', id: 'com.apple.TextEdit', name: 'TextEdit', scope: 'always' }]));
    const again = await access.callTool('request_access', { apps: ['TextEdit'], reason: '再申请一次' }, 15_000);
    expect(again.content?.[0]?.text).toBe('这些项目已获准，无需申请：TextEdit。');
  } finally { access.close(); }
});

test('A04 只这个会话范围、同会话排队串行、拒绝后 30 秒冷却不弹卡', async () => {
  const { sid, access } = await liveAccess('a04');
  const tok = await mainToken();
  const ws = wsEvents('http://127.0.0.1:7841');
  try {
    await ws.ready;
    const p0 = access.callTool('request_access', { apps: ['TextEdit'], reason: '会话内授权' }, 60_000);
    const pl0 = await ws.waitFor((e) => e.type === 'cu:access-request' && plOf(e)?.reason === '会话内授权', 10_000);
    expect(pl0).toBeTruthy();
    expect((await api('POST', `/computer-use/access/respond/${plOf(pl0).id}`, { decision: 'session' }, { token: tok })).status).toBe(200);
    const r0 = await p0;
    expect(r0.content?.[0]?.text).toBe('已获准：TextEdit（范围：只这个会话）。电脑操控运行时已按新授权重启，之前的 snapshot_id 与 element_token 已失效，请先重新读取窗口状态再操作。');
    expect(r0.structuredContent?.granted).toEqual([{ kind: 'app', id: 'com.apple.TextEdit', name: 'TextEdit', scope: 'session' }]);
    const lg = (await access.callTool('list_granted', {})).structuredContent || {};
    expect(lg.apps).toEqual([{ kind: 'app', id: 'com.apple.TextEdit', name: 'TextEdit', scope: 'session' }]);
    const g = (await api('GET', '/computer-use/grants')).body;
    const sg = (g.sessionGrants || []).find((s) => s.sessionId === sid);
    expect(sg, '只这个会话的授权应出现在 sessionGrants').toBeTruthy();
    expect(typeof sg.sessionTitle).toBe('string');
    expect(sg.items).toEqual([{ itemId: expect.any(String), kind: 'app', id: 'com.apple.TextEdit', name: 'TextEdit' }]);
    expect((g.apps || []).map((a) => a.bundleId)).not.toContain('com.apple.TextEdit');
    const before = ws.events.filter((e) => e.type === 'cu:access-request').length;
    const p1 = access.callTool('request_access', { clipboard: true, reason: '队列一' }, 60_000);
    const p2 = access.callTool('request_access', { browserProfile: true, reason: '队列二' }, 60_000);
    const e1 = await ws.waitFor((e) => e.type === 'cu:access-request' && plOf(e)?.reason === '队列一', 10_000);
    expect(e1, '第一个申请应弹卡').toBeTruthy();
    await sleep(700);
    expect(ws.events.filter((e) => e.type === 'cu:access-request').length - before, '同一会话同时只显示一张卡').toBe(1);
    await api('POST', `/computer-use/access/respond/${plOf(e1).id}`, { decision: 'deny' });
    const e2 = await ws.waitFor((e) => e.type === 'cu:access-request' && plOf(e)?.reason === '队列二', 10_000);
    expect(e2, '第一个结束后第二个应弹卡').toBeTruthy();
    expect(Date.parse(plOf(e2).expiresAt) <= Date.parse(plOf(e1).expiresAt), '排队的申请计时从入队时刻起算').toBe(true);
    await api('POST', `/computer-use/access/respond/${plOf(e2).id}`, { decision: 'deny' });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.content?.[0]?.text).toContain('用户拒绝了：读写剪贴板。');
    expect(r2.content?.[0]?.text).toContain('用户拒绝了：使用已登录的浏览器（会带上你的登录状态）。');
    const evCount = ws.events.filter((e) => e.type === 'cu:access-request').length;
    const t0 = Date.now();
    const cool = await access.callTool('request_access', { clipboard: true, reason: '冷却中重复申请' }, 8_000);
    expect(Date.now() - t0, '冷却应直接返回不挂起').toBeLessThan(5_000);
    expect(cool.content?.[0]?.text).toBe('刚刚已拒绝过相同申请，请勿在 30 秒内重复申请。');
    await sleep(400);
    expect(ws.events.filter((e) => e.type === 'cu:access-request').length, '冷却期不弹卡').toBe(evCount);
  } finally { ws.close(); access.close(); }
});
