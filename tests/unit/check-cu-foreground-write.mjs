#!/usr/bin/env node
// 前台操控写入侧(HTTP 凭证、限时、审计)+ 客户端源码守卫(r250 改为整体限时开关)。
//
// 做法与 r154 同口径:路由 handler 在假家目录子进程里跑(预加载改 os.userInfo),注入假控制层与
// 假时钟;不 listen、不碰真实 ~/.claude-gui;不起应用、不做任何前台/鼠标/键盘动作。
//
// 跑法:node tests/unit/check-cu-foreground-write.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeReport } from './q8-helpers/report.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const report = makeReport('check-cu-foreground-write');
const PRELOAD = pathToFileURL(join(HERE, 'q8-helpers', 'cu-preload.mjs')).href;
const ROUTE_URL = pathToFileURL(join(ROOT, 'server', 'routes', 'computer-use.js')).href;
const CONTROL_URL = pathToFileURL(join(ROOT, 'server', 'computer-use', 'cu-control.js')).href;
const TOKEN_URL = pathToFileURL(join(ROOT, 'server', 'computer-use', 'grant-token.js')).href;
const CLIENT = join(ROOT, 'client', 'src', 'components', 'CuGrants.jsx');

function runIsolated(script) {
  const base = fs.mkdtempSync(join(os.tmpdir(), 'c2-fg-write-'));
  try {
    const r = spawnSync(process.execPath, ['--import', PRELOAD, '--input-type=module', '-e', script], {
      encoding: 'utf8',
      env: { ...process.env, CU_TEST_HOME: base, C2_ROUTE: ROUTE_URL, C2_CONTROL: CONTROL_URL, C2_TOKEN: TOKEN_URL },
      timeout: 90_000,
    });
    let out = null;
    try { out = JSON.parse(String(r.stdout).trim().split('\n').pop() || 'null'); } catch { out = null; }
    return { out, stdout: String(r.stdout), stderr: String(r.stderr) };
  } finally {
    fs.rmSync(base, { recursive: true, force: true }); // 只删本测试自己建的临时目录
  }
}

const SCRIPT = `
import fs from 'node:fs';
import { join } from 'node:path';
import { format } from 'node:util';
fs.mkdirSync(join(process.env.CU_TEST_HOME, '.claude-gui', 'cu-runtime'), { recursive: true });
const control = await import(process.env.C2_CONTROL);
const { getGrantToken } = await import(process.env.C2_TOKEN);
const { default: router } = await import(process.env.C2_ROUTE);
const token = getGrantToken();
const manager = {
  lock: null, lockStatusVal: { held: true, lockedByOther: null }, runtimes: [],
  async acquireLock() {}, releaseLock() {}, async cleanupStale() {},
  async restartAll() { return { restarted: 0 }; }, getRuntimes() { return []; },
};
let clock = Date.parse('2026-12-19T12:00:00.000Z');
const timers = [];
const ctl = control.createComputerUseControl({
  platform: 'darwin', manager, resolveDriver: async () => null,
  probePermissions: async () => ({ ok: false, error: 'no' }), registerShutdownTask: null,
  restartDebounceMs: 0, getHomedir: () => process.env.CU_TEST_HOME, now: () => clock,
  setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
  clearTimer: () => {},
});
control.setComputerUseControlForTests(ctl);
const find = (path, method) => router.stack.find((l) => l.route && l.route.path === path && l.route.methods[method]).route.stack[0].handle;
const post = find('/computer-use/grants', 'post');
const get = find('/computer-use/grants', 'get');
const warns = [];
console.warn = (...a) => { warns.push(format(...a)); };
const filePath = join(process.env.CU_TEST_HOME, '.claude-gui', 'cu-runtime', 'grants.json');
const bytes = () => (fs.existsSync(filePath) ? fs.readFileSync(filePath).toString('base64') : null);
async function callPost(body, credential = 'none') {
  warns.length = 0;
  const headers = credential === 'ok' ? { 'x-cgui-grant-token': token }
    : credential === 'bad' ? { 'x-cgui-grant-token': 'not-the-token' } : {};
  const res = { statusCode: 200, body: undefined,
    status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  let threw = null;
  try { await post({ body, headers }, res, () => {}); } catch (e) { threw = String(e && e.message || e); }
  return { threw, status: res.statusCode, body: res.body, code: res.body && res.body.code, warns: [...warns] };
}
async function callGet() {
  const res = { statusCode: 200, body: undefined,
    status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  await get({ headers: {} }, res, () => {});
  return res.body;
}
const out = { token, clock };
out.w1 = await callPost({ foreground: { granted: true, minutes: 60 } }, 'none');
out.w1bad = await callPost({ foreground: { granted: true } }, 'bad');
out.w1File = bytes();
out.w2 = await callPost({ foreground: { granted: true } }, 'ok');
out.w2Get = await callGet();
out.w2File = JSON.parse(fs.readFileSync(filePath, 'utf8'));
out.w3 = [];
for (const minutes of [4, 241, 7.5, '30', null, 0, -5]) {
  const r = await callPost({ foreground: { granted: true, minutes } }, 'ok');
  out.w3.push({ minutes: String(minutes), status: r.status, code: r.code, error: r.body && r.body.error });
}
out.w3min = await callPost({ foreground: { granted: true, minutes: 5 } }, 'ok');
out.w3max = await callPost({ foreground: { granted: true, minutes: 240 } }, 'ok');
out.w4 = await callPost({ foreground: { granted: false } }, 'none');
out.w4Get = await callGet();
out.w5 = await callPost({ bundleId: 'com.apple.TextEdit', name: 'TextEdit', granted: true, foreground: { granted: true } }, 'ok');
// 最后一次成功审计日志(带凭证 but no token logged)
warns.length = 0;
const auditOk = await callPost({ bundleId: 'com.apple.TextEdit', name: 'TextEdit', granted: true }, 'ok');
out.auditOk = { status: auditOk.status, warns: auditOk.warns };
process.stdout.write(JSON.stringify(out));
`;

const r = runIsolated(SCRIPT);
const out = r.out;
const ready = () => assert.ok(out, `子进程没有输出可解析 JSON(stdout=${r.stdout.slice(0, 200)} stderr=${r.stderr.slice(0, 300)})`);

await report.check('W1', '不带凭证 / 错凭证开前台 → 403 CU_GRANT_FORBIDDEN,授权文件不变', 'green', () => {
  ready();
  for (const c of [out.w1, out.w1bad]) {
    assert.equal(c.threw, null, `handler 抛错 ${c.threw}`);
    assert.equal(c.status, 403);
    assert.equal(c.code, 'CU_GRANT_FORBIDDEN');
  }
  assert.equal(out.w1File, null, '被拒请求不得写 grants.json');
});

await report.check('W2', '带正确凭证开前台:200,默认 60 分钟 expiresAt,GET 回显 granted:true', 'red', () => {
  ready();
  assert.equal(out.w2.status, 200, JSON.stringify(out.w2.body));
  assert.equal(out.w2.body.foreground.granted, true);
  assert.equal(out.w2.body.foreground.expiresAt, new Date(out.clock + 60 * 60_000).toISOString());
  assert.equal(out.w2Get.foreground.granted, true);
  assert.equal(out.w2Get.foreground.expiresAt, out.w2.body.foreground.expiresAt);
  assert.equal(out.w2File.version, 2);
  assert.equal(out.w2File.foreground.granted, true);
  assert.equal(out.w2File.foreground.expiresAt, out.w2.body.foreground.expiresAt);
});

await report.check('W3', 'minutes 非法(4/241/小数/字符串/null/0/-5)→ 400;5 与 240 分钟通过', 'red', () => {
  ready();
  for (const c of out.w3) {
    assert.equal(c.status, 400, `minutes=${c.minutes}:状态 ${c.status}`);
    assert.equal(c.code, 'CU_INVALID_ARGUMENT', `minutes=${c.minutes}:code ${c.code}`);
    assert.equal(c.error, 'minutes 必须是 5 到 240 之间的整数。');
  }
  assert.equal(out.w3min.status, 200, JSON.stringify(out.w3min.body));
  assert.equal(out.w3min.body.foreground.expiresAt, new Date(out.clock + 5 * 60_000).toISOString());
  assert.equal(out.w3max.status, 200, JSON.stringify(out.w3max.body));
  assert.equal(out.w3max.body.foreground.expiresAt, new Date(out.clock + 240 * 60_000).toISOString());
});

await report.check('W4', 'foreground:false 不带凭证 → 200,关闭前台', 'green', () => {
  ready();
  assert.equal(out.w4.status, 200, JSON.stringify(out.w4.body));
  assert.equal(out.w4.body.foreground.granted, false);
  assert.equal(out.w4.body.foreground.expiresAt, null);
  assert.equal(out.w4Get.foreground.granted, false);
});

await report.check('W5', '按应用传 foreground 字段 → 400 CU_INVALID_ARGUMENT(前台已改为整体开关)', 'red', () => {
  ready();
  assert.equal(out.w5.status, 400);
  assert.equal(out.w5.code, 'CU_INVALID_ARGUMENT');
  assert.equal(out.w5.body.error, '前台操控已改为整体开关，请使用 foreground 字段。');
});

await report.check('W6', '审计日志含 foreground=yes/no 且不含凭证值', 'red', () => {
  ready();
  assert.equal(out.auditOk.status, 200);
  assert.equal(out.auditOk.warns.length, 1);
  assert.ok(out.auditOk.warns[0].includes('foreground=-'), `日志应含 foreground=-:${out.auditOk.warns[0]}`);
  assert.ok(out.auditOk.warns[0].includes('credential=yes'), `日志应含 credential=yes:${out.auditOk.warns[0]}`);
  assert.ok(!out.auditOk.warns[0].includes(out.token), '审计日志不得含面板凭证值');
});

await report.check('W7', 'CuGrants 客户端守卫:整体开关 testid/确认框/默认 60 分钟;positive 含整体前台;成功用响应覆盖;关闭不需确认', 'red', () => {
  const src = fs.readFileSync(CLIENT, 'utf8');
  assert.equal(src.includes('cu-grant-foreground'), false, '不应再有每行前台开关');
  assert.ok(src.includes("data-testid=\"cu-foreground-toggle\""), '缺少整体前台开关 testid');
  assert.ok(src.includes("testId: 'cu-foreground-confirm'"), '缺少整体前台确认框 testid');
  const mm = src.match(/const FG_MINUTES = (\d+)/);
  assert.ok(mm, '缺少 FG_MINUTES 常量');
  assert.equal(Number(mm[1]), 60, '默认分钟数应为 60');
  assert.ok(src.includes('postGrant({ foreground: { granted: true, minutes: FG_MINUTES } }'), '开启前台请求应带 minutes');
  assert.ok(src.includes('if (fgOn) { await postGrant({ foreground: { granted: false } }'), '关闭前台应直接撤销(无确认框)');
  assert.ok(src.includes('payload.foreground && payload.foreground.granted === true'), 'positive 判定应包含整体前台');
  assert.ok(src.includes("headers['X-CGUI-Grant-Token'] = token"), '扩权请求应带面板凭证头');
  assert.ok(src.includes('setGrants(normView(d))'), '成功后应以响应覆盖(不做乐观更新)');
});

process.exit(report.finish());
