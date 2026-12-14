// 不开页面的用例:行为清单 3、4、5、7(接口部分)、15、16。条目编号写在用例名里。
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import {
  HOME, RES, ROOT, UPSTREAM_LOG, T0, P_NAME, api, sleep, uniq, readFile, readJson, waitFor, alive,
  mkHome, mkWs, stdioSrv, stopBackend, startBackend, setDisabled, disabledOf, fakeHistory,
  mcpStarts, callsOf, statusOf, release,
} from './helpers/lib.mjs';

const mainHome = { home: HOME, claudeJson: path.join(HOME, '.claude.json'), calls: path.join(HOME, 'claude-calls.log'), work: path.join(HOME, 'work'), configDir: null };
const sinceBackendUp = async (ms) => { const w = T0 + ms - Date.now(); if (w > 0) await sleep(w); };

test('行为3 空闲会话停用立即生效,正在回复的会话下一条消息起生效,别的停用都落进命令行配置', async () => {
  test.setTimeout(170_000);
  const h = mkHome('i3', { servers: { s03: stdioSrv('s03'), t03: stdioSrv('t03') } });
  const b = await startBackend(h);
  const ws = mkWs(h, 'jia');
  const tag = `h${uniq()}`.replace(/[^A-Za-z0-9]/g, '');
  try {
    const A = await b.api.runTurn(ws, '会话A的第一条消息');
    const E = await b.api.startTurn(ws, `R230HOLD-${tag} 会话E的第一条消息`);
    expect(E.status, `E 发消息应成功:${E.text}`).toBe(200);
    expect(await E.waitSid(), 'E 应拿到会话编号').toBeTruthy();
    expect(await waitFor(() => readFile(UPSTREAM_LOG).includes(`hold-begin ${tag}`), 60_000), 'E 这一轮的上游回应应被扣住').toBeTruthy();
    expect(E.done, 'E 这一轮应还在回复').toBe(false);

    const put = await b.api.putWs({ cwd: ws, sessionId: A, name: 's03', enabled: false });
    expect(put.status, `PUT 应 200:${put.text}`).toBe(200);
    expect(put.body).toMatchObject({ ok: true, name: 's03', cwd: ws, enabled: false });
    await expect.poll(async () => statusOf(await b.api.getWs(ws, A), 's03'), { timeout: 3000, message: '3 秒内带 A 查,s03 应为 disabled' }).toBe('disabled');
    const rE = await b.api.getWs(ws, E.sid);
    expect(statusOf(rE, 's03'), 'E 这一轮结束前带 E 查,s03 仍为 connected').toBe('connected');

    release(tag);
    expect(await E.waitDone(), 'E 放行后这一轮应结束').toBe(true);
    await sleep(2000);
    const E2 = await b.api.startTurn(ws, 'E 的下一条消息', { sid: E.sid });
    expect(await E2.waitDone(), 'E 的下一轮应结束').toBe(true);
    await sleep(2000);
    expect(statusOf(await b.api.getWs(ws, E.sid), 's03'), 'E 下一条消息结束后 s03 应为 disabled').toBe('disabled');

    const put2 = await b.api.putWs({ cwd: ws, sessionId: A, name: 't03', enabled: false });
    expect(put2.status, `停用 t03 应 200:${put2.text}`).toBe(200);
  } finally {
    release(tag);
    stopBackend(b);
  }
  const pids = callsOf(h).map((c) => c.pid);
  await waitFor(() => pids.every((p) => !alive(p)), 30_000);
  const got = await waitFor(() => { const d = disabledOf(h.claudeJson, ws); return d.includes('s03') && d.includes('t03') ? d : null; }, 15_000);
  expect(got || disabledOf(h.claudeJson, ws).slice().sort(), '关掉后端之后,命令行配置里甲的停用名单应同时含 s03 与 t03').toEqual(['s03', 't03']);
});

test('行为4 没有运行中会话时停用:200、配置已改、不启动服务器、临时命令行进程都已退出、之后新会话里为 disabled', async () => {
  test.setTimeout(170_000);
  await sinceBackendUp(35_000);   // 避开后端启动约 8 秒后的后台检查
  const ws = mkWs(mainHome, 'i4');
  const before = mcpStarts('s04').length;
  const t0 = Date.now();
  const r = await api.putWs({ cwd: ws, name: 's04', enabled: false });
  const t1 = Date.now();
  expect(r.status, `停用应 200:${r.text}`).toBe(200);
  expect(r.body).toMatchObject({ ok: true, name: 's04', cwd: ws, enabled: false });
  expect(disabledOf(mainHome.claudeJson, ws), '命令行配置里甲的停用名单应含 s04').toContain('s04');
  await sleep(6000);
  expect(mcpStarts('s04').length, '返回后 6 秒内 s04 的启动记录不应新增').toBe(before);
  const mine = callsOf(mainHome).filter((c) => c.ts >= t0 && c.ts <= t1);
  expect(mine.filter((c) => alive(c.pid)).map((c) => c.pid), '这次请求期间新起的命令行进程都应已退出').toEqual([]);
  const sid = await api.runTurn(ws, '甲里新开的会话');
  expect(statusOf(await api.getWs(ws, sid), 's04'), '之后新会话里 s04 应为 disabled').toBe('disabled');
});

test('行为5 没有运行中会话时启用握手 20 秒的服务器:15 秒内 200、名单不含它、临时进程与被拉起的服务器都已退出', async () => {
  test.setTimeout(170_000);
  await sinceBackendUp(35_000);
  const ws = mkWs(mainHome, 'i5');
  setDisabled(mainHome.claudeJson, ws, ['s05']);
  const before = mcpStarts('s05').length;
  const t0 = Date.now();
  const r = await api.putWs({ cwd: ws, name: 's05', enabled: true }, { timeoutMs: 30_000 });
  const t1 = Date.now();
  expect(r.status, `启用应 200:${r.text}`).toBe(200);
  expect(t1 - t0, '应在 15 秒内返回').toBeLessThan(15_000);
  expect(r.body).toMatchObject({ ok: true, name: 's05', cwd: ws, enabled: true });
  expect(disabledOf(mainHome.claudeJson, ws), '命令行配置里甲的停用名单不应再含 s05').not.toContain('s05');
  await sleep(6000);
  const mine = callsOf(mainHome).filter((c) => c.ts >= t0 && c.ts <= t1);
  expect(mine.filter((c) => alive(c.pid)).map((c) => c.pid), '这次请求期间新起的命令行进程都应已退出').toEqual([]);
  const pulled = mcpStarts('s05').slice(before);
  expect(pulled.filter((c) => alive(c.pid)).map((c) => c.pid), 's05 这次被拉起的进程都应已退出').toEqual([]);
});

test('行为7a 插件带的服务器:甲有空闲会话时带 sessionId 停用返回 200,3 秒内该服务器为 disabled', async () => {
  test.setTimeout(170_000);
  const ws = mkWs(mainHome, 'i7a');
  const A = await api.runTurn(ws, '会话A的第一条消息');
  const before = await api.getWs(ws, A);
  expect(before.body && before.body.live, '先决条件:带 A 能取到连接状态').toBe(true);
  expect(statusOf(before, P_NAME), `先决条件:会话里应有插件服务器 ${P_NAME}`).toBeTruthy();
  const r = await api.putWs({ cwd: ws, sessionId: A, name: P_NAME, enabled: false });
  expect(r.status, `停用插件服务器应 200:${r.text}`).toBe(200);
  await expect.poll(async () => statusOf(await api.getWs(ws, A), P_NAME), { timeout: 3000, message: '3 秒内带 A 查,插件服务器应为 disabled' }).toBe('disabled');
});

async function cleanupScenario({ cfgDirMode, days, keepDays, serverName }) {
  const X = cfgDirMode ? path.join(ROOT, `cfg-${uniq('x')}`) : null;
  const h = mkHome(`i${serverName}`, { servers: { [serverName]: stdioSrv(serverName, 'slow') }, configDir: X, settings: cfgDirMode ? { cleanupPeriodDays: 60 } : {} });
  const proj = path.join(h.cfg, 'projects', 'p1');
  fs.mkdirSync(proj, { recursive: true });
  const files = {};
  for (const d of days) {
    const f = path.join(proj, `old${d}.jsonl`);
    fs.writeFileSync(f, JSON.stringify({ type: 'summary', summary: `old${d}` }) + '\n');
    const t = new Date(Date.now() - d * 86400_000);
    fs.utimesSync(f, t, t);
    files[d] = f;
  }
  expect(fs.existsSync(path.join(h.cfg, '.last-cleanup')), '触发之前 .last-cleanup 不应存在').toBe(false);
  const ws = mkWs(h, 'ws');
  const b = await startBackend(h);
  try {
    const t0 = Date.now();
    const r = await b.api.getTools(serverName, { cwd: ws }, { timeoutMs: 60_000 });
    expect(typeof r.status, `请求工具清单应有回应(约 15 秒超时返回,状态码不论):${r.text.slice(0, 200)}`).toBe('number');
    void t0;
    await sleep(5000);
  } finally { stopBackend(b); }
  void keepDays;
  return files;
}

test('行为15 CLAUDE_CONFIG_DIR 为绝对路径、保留 60 天:40 天前的会话记录仍在,70 天前的被清理', async () => {
  test.setTimeout(170_000);
  const files = await cleanupScenario({ cfgDirMode: true, days: [40, 70], serverName: 'slow15' });
  expect(fs.existsSync(files[40]), '40 天前的记录应仍在').toBe(true);
  expect(fs.existsSync(files[70]), '70 天前的记录应已被清理').toBe(false);
});

test('行为16 不带 CLAUDE_CONFIG_DIR、没写保留天数(默认 30 天):40 天前的被清理,5 天前的仍在', async () => {
  test.setTimeout(170_000);
  const files = await cleanupScenario({ cfgDirMode: false, days: [40, 5], serverName: 'slow16' });
  expect(fs.existsSync(files[40]), '40 天前的记录应已被清理').toBe(false);
  expect(fs.existsSync(files[5]), '5 天前的记录应仍在').toBe(true);
});

void RES; void readJson; void fakeHistory;
