// r250 运行时生命周期、授权重启语义、命令行 MCP 注入与工具名单(假命令行 + 假驱动)。
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnBackend, startSession, startAccessServer, parseMcpFromArgv, parseToolsFromArgv, manifest, waitFor, sleep, readJson, readText, uniq, exists, FAKE_DRIVER, WORKTREE } from './helpers/backend.mjs';
import { pretrustWorkspace } from '../pretrust.mjs';
import { shortId } from './helpers/common.mjs';
import { OPEN_TOOLS, DISALLOWED_TOOLS } from './helpers/tool-lists.mjs';

let portSeq = 7860;
const nextPort = () => { portSeq += 1; return portSeq; };

async function prepSession(inst, tag) {
  const cwd = path.join(fs.realpathSync(os.tmpdir()), `r250-${tag}-ws-${uniq()}`);
  fs.mkdirSync(cwd, { recursive: true });
  pretrustWorkspace(inst.home, cwd);
  const sess = await startSession(inst.base, cwd, { root: inst.root, prompt: `R250 ${tag}` });
  expect(sess.status, `前置:会话 ${tag} 应能启动`).toBe(200);
  const sp = sess.spawn || await waitFor(async () => inst.spawnOf(sess.sid), 10_000, 200);
  expect(sp, `前置:会话 ${tag} 应有命令行启动记录`).toBeTruthy();
  return { cwd, sess, sp };
}
const runtimeOf = async (inst, sid) => waitFor(async () => { const r = await inst.http('GET', '/computer-use/runtime'); return (r.body?.runtimes || []).find((x) => x.sessionId === sid) || null; }, 15_000, 250);

test('M01 启用后起会话创建运行时:短号命名文件、pid 记录、GET /runtime 字段、驱动派生记录与环境变量', async () => {
  const inst = spawnBackend('m01', { port: nextPort() });
  try {
    await inst.start();
    expect((await inst.http('POST', '/computer-use/enable', { enabled: true })).status).toBe(200);
    const tok = await inst.token();
    expect((await inst.http('POST', '/computer-use/grants', { bundleId: 'com.apple.TextEdit', name: 'TextEdit', granted: true }, { token: tok })).status).toBe(200);
    const { sess } = await prepSession(inst, 'm01');
    const rt = await runtimeOf(inst, sess.sid);
    expect(rt, '应创建该会话的运行时').toBeTruthy();
    expect(Object.keys(rt).sort()).toEqual(['lastRestartReason', 'manifestPath', 'pid', 'policyPath', 'restarts', 'sessionId', 'socket', 'startedAt']);
    expect(rt.restarts).toBe(0);
    expect(rt.lastRestartReason).toBeNull();
    expect(rt.pid > 0).toBe(true);
    const short = shortId(sess.sid);
    const sdir = path.join(inst.runtimeDir, 's');
    const base = path.basename(rt.socket).replace(/\.sock$/, '');
    expect(rt.socket).toBe(path.join(sdir, `${base}.sock`));
    expect(base === short || new RegExp(`^${short}-[0-9a-f]{4}$`).test(base), '短号应为 sha256(sessionId) 前 12 位(冲突可加 -4 位)').toBe(true);
    for (const f of [rt.socket, path.join(sdir, `${base}.pid`), rt.manifestPath, rt.policyPath]) expect(exists(f), `${f} 应存在`).toBe(true);
    expect(path.dirname(rt.manifestPath)).toBe(sdir);
    expect(path.dirname(rt.policyPath)).toBe(sdir);
    const pid = readJson(path.join(sdir, `${base}.pid`));
    expect(Object.keys(pid).sort()).toEqual(['backendPid', 'backendStartedAt', 'exe', 'pid', 'sessionId', 'startedAt']);
    expect(pid.sessionId).toBe(sess.sid);
    expect(pid.pid).toBe(rt.pid);
    expect(pid.exe).toBe(FAKE_DRIVER);
    expect(pid.startedAt).toBe(rt.startedAt);
    const lock = readJson(path.join(inst.runtimeDir, 'lock'));
    expect(pid.backendPid).toBe(lock.pid);
    expect(pid.backendStartedAt).toBe(lock.startedAt);
    const st = await inst.http('GET', '/computer-use/status');
    expect(st.body.runtimes).toEqual([{ sessionId: sess.sid, pid: rt.pid, socket: rt.socket, startedAt: rt.startedAt, restarts: 0 }]);
    const serve = inst.driverRecords().filter((r) => r.kind === 'serve').pop();
    expect(serve, '假驱动应被派生为 serve').toBeTruthy();
    expect(serve.argv).toContain(rt.socket);
    expect(serve.env.CUA_DRIVER_EMBEDDED).toBe('1');
    expect(serve.env.CUA_DRIVER_HOST_BUNDLE_ID).toBe('com.claudegui.desktop');
  } finally { await inst.stop(); }
});

test('M02 授权变化重启运行时:串行递增 restarts、reason 取值、会话级只重启该会话、restart-all 与 100ms 合并', async () => {
  const inst = spawnBackend('m02', { port: nextPort() });
  let access = null;
  try {
    await inst.start();
    expect((await inst.http('POST', '/computer-use/enable', { enabled: true })).status).toBe(200);
    const tok = await inst.token();
    expect((await inst.http('POST', '/computer-use/grants', { bundleId: 'com.apple.TextEdit', name: 'TextEdit', granted: true }, { token: tok })).status).toBe(200);
    const A = await prepSession(inst, 'm02a');
    const r0 = await runtimeOf(inst, A.sess.sid);
    expect(r0, '会话 A 运行时').toBeTruthy();
    const after = async (sid, n, reason, label) => {
      const r = await waitFor(async () => { const x = await runtimeOf(inst, sid); return x && x.restarts >= n && x.lastRestartReason === reason ? x : null; }, 15_000, 150);
      expect(r, `${label}:应重启到 restarts=${n} reason=${reason}`).toBeTruthy();
      return r;
    };
    const r1 = (await inst.http('POST', '/computer-use/grants', { clipboard: true }, { token: tok })).status === 200 ? await after(A.sess.sid, 1, 'grant', '剪贴板全局授权') : null;
    expect(r1, '全局授权应触发重启').toBeTruthy();
    expect(r1.pid).not.toBe(r0.pid);
    expect(await waitFor(async () => { try { process.kill(r0.pid, 0); return false; } catch { return true; } }, 4000, 100)).toBe(true);
    expect(readText(inst.logPath)).toContain(`[cu-runtime] restart session=${shortId(A.sess.sid)} reason=grant`);
    expect((await inst.http('POST', '/computer-use/grants', { foreground: { granted: true, minutes: 5 } }, { token: tok })).status).toBe(200);
    const r2 = await after(A.sess.sid, 2, 'foreground-on', '前台开启');
    const mcp = parseMcpFromArgv(A.sp.argv);
    const aenv = mcp?.mcpServers?.['ccgui-cu-access']?.env || {};
    access = startAccessServer({ HOME: inst.home, ...aenv });
    await access.initialize();
    const pS = access.callTool('request_access', { browserProfile: true, reason: '会话内浏览器' }, 60_000);
    const pend = await waitFor(async () => { const r = await inst.http('GET', '/computer-use/access/pending'); return r.body?.requests?.[0] || null; }, 10_000, 150);
    expect(pend, '应出现未决申请').toBeTruthy();
    expect((await inst.http('POST', `/computer-use/access/respond/${pend.id}`, { decision: 'session' }, { token: tok })).status).toBe(200);
    expect((await pS).isError).not.toBe(true);
    await after(A.sess.sid, 3, 'session-grant', '会话级浏览器授权');
    const B = await prepSession(inst, 'm02b');
    const b0 = await runtimeOf(inst, B.sess.sid);
    expect(b0 && b0.restarts === 0).toBe(true);
    // 剪贴板已在前面全局授权,改申请尚未获准的另一个应用来验证「只这个会话」不影响会话 B。
    const pA = access.callTool('request_access', { apps: ['Calculator'], reason: '会话内应用' }, 60_000);
    const pend2 = await waitFor(async () => { const r = await inst.http('GET', '/computer-use/access/pending'); return r.body?.requests?.[0] || null; }, 10_000, 150);
    expect(pend2).toBeTruthy();
    expect((await inst.http('POST', `/computer-use/access/respond/${pend2.id}`, { decision: 'session' }, { token: tok })).status).toBe(200);
    await pA;
    const a3 = await after(A.sess.sid, 4, 'session-grant', '会话级剪贴板');
    expect(a3.restarts).toBe(4);
    let bNow = await runtimeOf(inst, B.sess.sid);
    expect(bNow.restarts, '会话级授权不影响会话 B').toBe(0);
    expect(bNow.pid).toBe(b0.pid);
    expect((await inst.http('POST', '/computer-use/grants', { browserProfile: true }, { token: tok })).status).toBe(200);
    await after(A.sess.sid, 5, 'grant', '全局浏览器授权 A');
    bNow = await after(B.sess.sid, 1, 'grant', '全局浏览器授权 B');
    expect(bNow.pid).not.toBe(b0.pid);
    const ra = await inst.http('POST', '/computer-use/runtime/restart-all');
    expect(ra.status).toBe(200);
    expect(ra.body).toEqual({ ok: true, restarted: 2 });
    await after(A.sess.sid, 6, 'recheck', 'restart-all A');
    await after(B.sess.sid, 2, 'recheck', 'restart-all B');
    const a4 = await runtimeOf(inst, A.sess.sid);
    const b1 = await runtimeOf(inst, B.sess.sid);
    const [g1, g2] = await Promise.all([
      inst.http('POST', '/computer-use/grants', { clipboard: false }),
      inst.http('POST', '/computer-use/grants', { screenScope: true }, { token: tok }),
    ]);
    expect(g1.status).toBe(200);
    expect(g2.status).toBe(200);
    await sleep(1200);
    const a5 = await runtimeOf(inst, A.sess.sid);
    expect(a5.restarts - a4.restarts, '100ms 窗口内两次触发应合并为一次重启').toBe(1);
    expect(a5.lastRestartReason).toBe('grant');
    expect(a5.pid).not.toBe(a4.pid);
    const b2 = await runtimeOf(inst, B.sess.sid);
    expect(b2.restarts - b1.restarts).toBe(1);
  } finally {
    try { access?.close(); } catch { /* */ }
    await inst.stop();
  }
});

test('M03 命令行 MCP 注入与工具名单:两份 MCP 配置、43 个允许工具、22 个禁用工具、不写 ~/.claude.json', async () => {
  const inst = spawnBackend('m03', { port: nextPort() });
  try {
    await inst.start();
    expect((await inst.http('POST', '/computer-use/enable', { enabled: true })).status).toBe(200);
    const tok = await inst.token();
    expect((await inst.http('POST', '/computer-use/grants', { bundleId: 'com.apple.TextEdit', name: 'TextEdit', granted: true }, { token: tok })).status).toBe(200);
    const { sess, sp } = await prepSession(inst, 'm03');
    const rt = await runtimeOf(inst, sess.sid);
    expect(rt).toBeTruthy();
    const cfg = parseMcpFromArgv(sp.argv);
    expect(cfg, '命令行参数里应有 --mcp-config 且含 mcpServers').toBeTruthy();
    const srv = cfg.mcpServers;
    expect(Object.keys(srv).sort()).toEqual(['ccgui-computer-use', 'ccgui-cu-access']);
    expect(srv['ccgui-computer-use'].type).toBe('stdio');
    expect(srv['ccgui-computer-use'].command).toBe(FAKE_DRIVER);
    expect(srv['ccgui-computer-use'].args).toEqual(['mcp', '--embedded', '--socket', rt.socket]);
    expect(srv['ccgui-cu-access'].type).toBe('stdio');
    expect(path.resolve(srv['ccgui-cu-access'].args[0])).toBe(path.join(WORKTREE, 'server', 'computer-use', 'access-server.js'));
    expect(typeof srv['ccgui-cu-access'].env?.CCGUI_CU_ACCESS_URL).toBe('string');
    expect(srv['ccgui-cu-access'].env.CCGUI_CU_ACCESS_URL.length).toBeGreaterThan(0);
    expect(typeof srv['ccgui-cu-access'].env?.CCGUI_CU_ACCESS_TOKEN).toBe('string');
    expect(typeof srv['ccgui-cu-access'].env.CCGUI_CU_ACCESS_TOKEN).toBe('string');
    expect(srv['ccgui-cu-access'].env.CCGUI_CU_ACCESS_TOKEN.length).toBeGreaterThan(0);
    const allowed = parseToolsFromArgv(sp.argv, '--allowedTools');
    const denied = parseToolsFromArgv(sp.argv, '--disallowedTools');
    const expAllowed = [...OPEN_TOOLS.map((n) => `mcp__ccgui-computer-use__${n}`), 'mcp__ccgui-cu-access__request_access', 'mcp__ccgui-cu-access__list_granted'].sort();
    const expDenied = DISALLOWED_TOOLS.map((n) => `mcp__ccgui-computer-use__${n}`).sort();
    expect(allowed.sort()).toEqual(expAllowed);
    expect(denied.sort()).toEqual(expDenied);
    expect(allowed.filter((n) => denied.includes(n)), '允许与禁用不得有交集').toEqual([]);
    // 63 = 41 个开放电脑操控工具 + 22 个不开放;另外 2 个是 ccgui-cu-access 的申请/查询工具(只在 allowed)。
    expect(allowed.length + denied.length).toBe(65);
    const cj = readJson(path.join(inst.home, '.claude.json'));
    expect(cj?.mcpServers?.['ccgui-computer-use'], '不应写 ~/.claude.json').toBeUndefined();
    const state = readJson(path.join(inst.runtimeDir, 'state.json'));
    expect(state.thirdPartyLoad).toBe(true);
  } finally { await inst.stop(); }
});

test('M04 未启用、驱动无效、单实例被占时都不注入两个 MCP,被占实例不创建运行时', async () => {
  const mkCwd = (home, tag) => { const cwd = path.join(fs.realpathSync(os.tmpdir()), `r250-${tag}-ws-${uniq()}`); fs.mkdirSync(cwd, { recursive: true }); pretrustWorkspace(home, cwd); return cwd; };
  const rawSession = async (inst, cwd) => {
    const sid = crypto.randomUUID();
    const r = await inst.http('POST', '/api/chat', { sessionId: sid, cwd, prompt: 'R250 m04', permissionMode: 'default', promptSuggestions: false });
    expect(r.status, '会话启动应 200').toBe(200);
    const rec = await waitFor(() => {
      const f = path.join(inst.home, 'fake-claude', 'spawn.jsonl');
      const row = (readText(f) || '').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean).find((x) => x.kind === 'session' && x.sid === sid);
      return row || null;
    }, 15_000, 200);
    expect(rec, '应有命令行启动记录').toBeTruthy();
    return rec;
  };
  const noInjection = (sp, label) => {
    const cfg = parseMcpFromArgv(sp.argv);
    const keys = Object.keys(cfg?.mcpServers || {});
    expect(keys, `${label}:不应注入 ccgui-computer-use`).not.toContain('ccgui-computer-use');
    expect(keys, `${label}:不应注入 ccgui-cu-access`).not.toContain('ccgui-cu-access');
  };
  const d1 = spawnBackend('m04-off', { port: nextPort() });
  try {
    await d1.start();
    const cwd = mkCwd(d1.home, 'm04-off');
    noInjection(await rawSession(d1, cwd), '未启用');
  } finally { await d1.stop(); }

  const d2 = spawnBackend('m04-invalid', { port: nextPort(), scenario: { versionMode: 'unparsable' } });
  try {
    await d2.start();
    const st = await d2.http('GET', '/computer-use/status');
    expect(st.body.reason).toBe('CU_DRIVER_INVALID');
    const cwd = mkCwd(d2.home, 'm04-invalid');
    noInjection(await rawSession(d2, cwd), '驱动无效');
  } finally { await d2.stop(); }

  const shared = path.join(manifest().dataRoot, `m04-lock-home-${uniq()}`);
  fs.mkdirSync(path.join(shared, '.claude-gui'), { recursive: true });
  fs.mkdirSync(path.join(shared, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(shared, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, projects: {} }, null, 2));
  const a = spawnBackend('m04-lock-a', { port: nextPort(), home: shared });
  const b = spawnBackend('m04-lock-b', { port: nextPort(), home: shared });
  try {
    await a.start();
    expect((await a.http('POST', '/computer-use/enable', { enabled: true })).status).toBe(200);
    await b.start();
    const stB = await b.http('GET', '/computer-use/status');
    expect(stB.body.reason).toBe('CU_RUNTIME_LOCKED');
    expect(stB.body.runtimes).toEqual([]);
    const cwd = mkCwd(shared, 'm04-lock');
    noInjection(await rawSession(b, cwd), '单实例被占');
    expect((await b.http('GET', '/computer-use/runtime')).body.runtimes, '被占实例不创建运行时').toEqual([]);
  } finally {
    await a.stop(); await b.stop();
  }
});
