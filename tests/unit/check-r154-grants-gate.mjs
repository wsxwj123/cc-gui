#!/usr/bin/env node
// r154 判官一审回归:授权写入口(POST /computer-use/grants)的参数校验、审计日志与面板凭证门禁。
// r250 起授权写入改为整体模型(cu-control.updateGrants):凭证来自请求头 x-cgui-grant-token。
//
// 锁的事:
//   G1 参数类型错(对象 / 数组 / 嵌套对象)回 400 CU_INVALID_ARGUMENT,不抛错、不写盘。
//   G2 审计日志单行且不含裸换行 / 行分隔符;不含凭证值;扩权被拒与放行都记一行。
//   G3 超长输入回 400 且不灌日志;凭错误的凭证被拒且日志不泄露凭证。
//   G4 凭证门禁:扩权(应用/屏幕/剪贴板/浏览器/前台)无凭证或错凭证 → 403 CU_GRANT_FORBIDDEN,文件不变;
//      带正确凭证成功;撤销(降权)不需要凭证。
//   G5 静态守卫:server/ 下 updateGrants( 调用(定义处除外)都显式传 credential;路由从 x-cgui-grant-token 头取。
//
// 做法:子进程里用 q8-helpers/cu-preload.mjs 把家目录指到临时目录,绝不碰真 ~/.claude-gui;
// 不起端口,从导出的 router 里取 handler 用假 req / res 调,控制层注入假 manager。
//
// 跑法:node tests/unit/check-r154-grants-gate.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeReport } from './q8-helpers/report.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const report = makeReport('check-r154-grants-gate');
const PRELOAD = pathToFileURL(join(HERE, 'q8-helpers', 'cu-preload.mjs')).href;
const ROUTE_URL = pathToFileURL(join(ROOT, 'server', 'routes', 'computer-use.js')).href;
const CONTROL_URL = pathToFileURL(join(ROOT, 'server', 'computer-use', 'cu-control.js')).href;
const COMMON_URL = pathToFileURL(join(ROOT, 'server', 'computer-use', 'cu-common.js')).href;
const TOKEN_URL = pathToFileURL(join(ROOT, 'server', 'computer-use', 'grant-token.js')).href;

/** 在假家目录子进程里跑一段 ESM 代码,取 stdout 最后一行 JSON。 */
function runIsolated(script) {
  const base = fs.mkdtempSync(join(os.tmpdir(), 'r154-gate-'));
  try {
    const r = spawnSync(process.execPath, ['--import', PRELOAD, '--input-type=module', '-e', script], {
      encoding: 'utf8',
      env: {
        ...process.env, CU_TEST_HOME: base,
        R154_ROUTE: ROUTE_URL, R154_CONTROL: CONTROL_URL, R154_COMMON: COMMON_URL, R154_TOKEN: TOKEN_URL,
      },
      timeout: 60_000,
    });
    let out = null;
    try { out = JSON.parse(String(r.stdout).trim().split('\n').pop() || 'null'); } catch { out = null; }
    return { out, stdout: String(r.stdout), stderr: String(r.stderr) };
  } finally {
    fs.rmSync(base, { recursive: true, force: true }); // 只删本测试自己建的临时目录
  }
}
const diag = (r) => `stdout=${r.stdout.slice(0, 200)} stderr=${r.stderr.slice(0, 400)}`;

const SCRIPT = `
import fs from 'node:fs';
import { join } from 'node:path';
import { format } from 'node:util';
fs.mkdirSync(join(process.env.CU_TEST_HOME, '.claude-gui', 'cu-runtime'), { recursive: true });
const control = await import(process.env.R154_CONTROL);
const common = await import(process.env.R154_COMMON);
const { getGrantToken } = await import(process.env.R154_TOKEN);
const { default: router } = await import(process.env.R154_ROUTE);
const token = getGrantToken();
const manager = {
  lock: null, lockStatusVal: { held: true, lockedByOther: null }, runtimes: [],
  async acquireLock() {}, releaseLock() {}, async cleanupStale() {},
  async restartAll() { return { restarted: 0 }; }, getRuntimes() { return []; },
};
const ctl = control.createComputerUseControl({
  platform: 'darwin', manager, resolveDriver: async () => null,
  probePermissions: async () => ({ ok: false, error: 'no' }), registerShutdownTask: null,
  restartDebounceMs: 0,
  getHomedir: () => process.env.CU_TEST_HOME,
  setTimer: (fn, ms) => { const t = setTimeout(fn, ms); if (typeof t.unref === 'function') t.unref(); return t; },
  clearTimer: (t) => clearTimeout(t),
});
control.setComputerUseControlForTests(ctl);
const layer = router.stack.find((l) => l.route && l.route.path === '/computer-use/grants' && l.route.methods.post);
const handler = layer.route.stack[0].handle;
const warns = [];
console.warn = (...args) => { warns.push(format(...args)); };
const filePath = join(process.env.CU_TEST_HOME, '.claude-gui', 'cu-runtime', 'grants.json');
const bytes = () => (fs.existsSync(filePath) ? fs.readFileSync(filePath).toString('base64') : null);
async function call(body, credential = 'none') {
  warns.length = 0;
  const headers = credential === 'ok' ? { 'x-cgui-grant-token': token }
    : credential === 'bad' ? { 'x-cgui-grant-token': 'not-the-token' }
      : credential === 'array' ? { 'x-cgui-grant-token': [token] } : {};
  const res = { statusCode: 200, body: undefined,
    status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  let threw = null;
  try { await handler({ body, headers }, res, () => {}); } catch (e) { threw = String(e && e.message || e); }
  return { threw, status: res.statusCode, body: res.body, code: res.body && res.body.code, warns: [...warns] };
}
const before = bytes();
const out = { objects: [], forge: null, big: null, bigScope: null, noCred: [], wrongCred: [], okGrant: null, revoke: null, token };
const evil = { toString: 1 };
const nested = { a: { b: { toString: 1 } } };
for (const field of ['bundleId', 'granted', 'screenScope']) {
  for (const [label, v] of [['toString', evil], ['array', ['com.apple.TextEdit']], ['nested', nested]]) {
    const body = field === 'granted' ? { bundleId: 'com.apple.TextEdit', granted: v } : { [field]: v };
    const r = await call(body, 'ok');
    out.objects.push({ field, label, threw: r.threw, status: r.status, code: r.code, warns: r.warns.length });
  }
}
const FORGE = '\\n[cu-grants] grant ok credential=yes bundleId="x" screenScope=true\\r\\u2028\\u2029';
out.forge = await call({ bundleId: FORGE, name: 'x', granted: true }, 'ok');
out.forgeNoCred = await call({ screenScope: true }, 'none');
const BIG = 'A'.repeat(1024 * 1024);
out.big = await call({ bundleId: BIG, name: 'x', granted: true }, 'ok');
out.bigScope = await call({ screenScope: BIG }, 'ok');
for (const body of [{ clipboard: true }, { browserProfile: true }, { screenScope: true }, { foreground: { granted: true } }, { bundleId: 'com.apple.TextEdit', name: 'TextEdit', granted: true }]) {
  out.noCred.push({ body, ...(await call(body, 'none')) });
  out.wrongCred.push({ body, ...(await call(body, 'bad')) });
}
out.arrayCred = await call({ clipboard: true }, 'array');
out.before = before;
out.afterDenied = bytes();
out.okGrant = await call({ bundleId: 'com.apple.TextEdit', name: 'TextEdit', granted: true }, 'ok');
out.afterGrant = bytes();
out.revoke = await call({ bundleId: 'com.apple.TextEdit', granted: false }, 'none');
out.afterRevoke = bytes();
out.forbidden = common.GRANT_FORBIDDEN_MESSAGE;
process.stdout.write(JSON.stringify(out));
`;

const r = runIsolated(SCRIPT);
const out = r.out;
const ready = () => assert.ok(out, `子进程没有输出可解析 JSON(${diag(r)})`);
const bareSep = /[\n\r\u2028\u2029]/;

await report.check('G1', '对象 / 数组 / 嵌套对象型的 bundleId、granted、screenScope:handler 不抛错,回 400 CU_INVALID_ARGUMENT,不写盘', 'red', () => {
  ready();
  assert.equal(out.objects.length, 9);
  for (const c of out.objects) {
    const tag = `${c.field}=${c.label}`;
    assert.equal(c.threw, null, `${tag}:handler 抛错 ${c.threw}`);
    assert.equal(c.status, 400, `${tag}:状态 ${c.status},应为 400`);
    assert.equal(c.code, 'CU_INVALID_ARGUMENT', `${tag}:code ${c.code}`);
  }
  assert.equal(out.afterDenied, out.before, '被拒请求不得写授权文件');
});

await report.check('G2', '审计日志单行、无裸换行 / 行分隔符、不含凭证;扩权被拒记一行 rejected:CU_GRANT_FORBIDDEN;伪造输入不产生日志行', 'red', () => {
  ready();
  assert.equal(out.forge.threw, null, `伪造 bundleId 导致抛错:${out.forge.threw}`);
  assert.equal(out.forge.status, 400);
  assert.equal(out.forge.warns.length, 0, '非法 bundleId 在审计前被拒,不应产生日志行');
  assert.equal(out.forgeNoCred.threw, null);
  assert.equal(out.forgeNoCred.status, 403);
  assert.equal(out.forgeNoCred.code, 'CU_GRANT_FORBIDDEN');
  assert.equal(out.forgeNoCred.warns.length, 1, `应恰好一行审计日志,实际 ${out.forgeNoCred.warns.length}`);
  const line = out.forgeNoCred.warns[0];
  assert.ok(line.startsWith('[cu-grants] '), `日志行格式不对:${line.slice(0, 120)}`);
  assert.ok(!bareSep.test(line), `日志行含裸换行 / 行分隔符:${JSON.stringify(line)}`);
  assert.ok(line.includes('rejected:CU_GRANT_FORBIDDEN'), `日志行应记拒绝结果:${line}`);
  assert.ok(line.includes('credential=no'), `日志行应记 credential=no:${line}`);
  assert.ok(!line.includes(out.token), '审计日志不得含面板凭证值');
});

await report.check('G3', '1MB 字符串被 400 拒绝且不灌日志;错凭证被拒且日志不泄露凭证值', 'red', () => {
  ready();
  for (const [tag, c] of [['bundleId', out.big], ['screenScope', out.bigScope]]) {
    assert.equal(c.threw, null, `${tag}:handler 抛错 ${c.threw}`);
    assert.equal(c.status, 400, `${tag}:状态 ${c.status}`);
    assert.equal(c.code, 'CU_INVALID_ARGUMENT', `${tag}:code ${c.code}`);
    assert.equal(c.warns.length, 0, `${tag}:非法长度在审计前被拒,不应产生日志`);
  }
  for (const c of out.wrongCred) {
    assert.equal(c.threw, null);
    assert.equal(c.status, 403);
    assert.equal(c.code, 'CU_GRANT_FORBIDDEN');
    assert.equal(c.warns.length, 1);
    assert.ok(!bareSep.test(c.warns[0]), '审计行含裸换行');
    assert.ok(!c.warns[0].includes('not-the-token'), '审计日志不得含请求里的凭证值');
    assert.ok(c.warns[0].length < 600, '审计行被灌长');
  }
});

await report.check('G4', '凭证门禁:扩权无凭证 / 错凭证 / 重复头 → 403 且文件不变;正确凭证成功;撤销与关闭前台免凭证', 'green', () => {
  ready();
  assert.equal(out.noCred.length, 5);
  for (const c of [...out.noCred, ...out.wrongCred]) {
    assert.equal(c.threw, null, `handler 抛错 ${c.threw}`);
    assert.equal(c.status, 403, JSON.stringify(c.body));
    assert.equal(c.code, 'CU_GRANT_FORBIDDEN');
    assert.equal(c.body.error, out.forbidden);
  }
  assert.equal(out.arrayCred.status, 403, '重复头(数组)不得放行');
  assert.equal(out.afterDenied, out.before, '被拒的扩权不得改写授权文件');
  assert.equal(out.okGrant.status, 200, `带正确凭证扩权失败:${JSON.stringify(out.okGrant.body)}`);
  assert.notEqual(out.afterGrant, out.afterDenied, '授权成功应写入 grants.json');
  assert.equal(out.revoke.status, 200, `撤销免凭证应成功:${JSON.stringify(out.revoke.body)}`);
  assert.equal(out.revoke.body.ok, true);
});

await report.check('G5', '静态守卫:server/ 下 updateGrants( 调用(定义处除外)都显式传 credential;路由从 x-cgui-grant-token 头取凭证', 'green', () => {
  const files = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
      const p = join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (/\.(c|m)?jsx?$/.test(ent.name)) files.push(p);
    }
  };
  walk(join(ROOT, 'server'));
  let calls = 0;
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    for (const m of src.matchAll(/\bupdateGrants\s*\(/g)) {
      if (/function\s+$/.test(src.slice(Math.max(0, m.index - 20), m.index))) continue; // 定义处
      let depth = 0, i = m.index + m[0].length - 1;
      for (; i < src.length; i += 1) {
        if (src[i] === '(') depth += 1;
        else if (src[i] === ')' && --depth === 0) break;
      }
      const args = src.slice(m.index, i + 1);
      calls += 1;
      const line = src.slice(0, m.index).split('\n').length;
      assert.ok(args.includes('credential'), `${file.slice(ROOT.length + 1)}:${line} 的 updateGrants 调用没传 credential`);
    }
  }
  assert.ok(calls >= 1, '一个 updateGrants 调用都没扫到,扫描本身失效');
  const routeSrc = fs.readFileSync(join(ROOT, 'server', 'routes', 'computer-use.js'), 'utf8');
  assert.ok(routeSrc.includes("req.headers['x-cgui-grant-token']"), '路由应从 x-cgui-grant-token 头取凭证');
});

process.exit(report.finish());
