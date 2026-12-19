#!/usr/bin/env node
// r250 T6 —— 权限探测与宿主 App 解析(check-r250-cu-doctor)。
// 覆盖:appNameFromExecutable / hostAppFromSource / fallbackHostApp / parseCheckPermissionsResult、
// probePermissions 对假驱动(返回 JSON / 非 JSON / isError / 不存在驱动)的回退与彻底清理、三开关环境变量、单飞。
// 跑法:node tests/unit/check-r250-cu-doctor.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, chmodSync, writeFileSync, readFileSync, rmSync, readdirSync, existsSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

const TMP = mkdtempSync('/tmp/cu-doc-');
const HOME = join(TMP, 'h');
mkdirSync(join(HOME, '.claude-gui'), { recursive: true });
const realUserInfo = os.userInfo;
os.userInfo = (...a) => ({ ...realUserInfo(...a), homedir: HOME });
os.homedir = () => HOME;
syncBuiltinESMExports();

const doc = await import('../../server/computer-use/cu-doctor.js');
const controlMod = await import('../../server/computer-use/cu-control.js');

let passed = 0;
let failed = 0;
async function check(id, title, fn) {
  try { await fn(); passed += 1; console.log(`ok   ${id}${title ? ` ${title}` : ''}`); }
  catch (e) {
    failed += 1;
    const at = e.stack ? e.stack.split('\n').find((l) => l.includes('check-r250-cu-doctor')) : '';
    console.log(`FAIL ${id}${title ? ` ${title}` : ''}\n     ${String(e.message).split('\n').slice(0, 3).join(' ')}\n     ${at || ''}`);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const FAKE = join(TMP, 'fake-driver.mjs');
writeFileSync(FAKE, `#!/usr/bin/env node
import fs from 'node:fs';
import net from 'node:net';
const argv = process.argv.slice(2);
const argOf = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
const rec = (o) => { try { if (process.env.CUA_FAKE_RECORD) fs.appendFileSync(process.env.CUA_FAKE_RECORD, JSON.stringify({ argv, ...o }) + '\\n'); } catch {} };
rec({ kind: argv[0], env: { t: process.env.CUA_TELEMETRY_ENABLED, r: process.env.CUA_DRIVER_RS_TELEMETRY_ENABLED, u: process.env.CUA_DRIVER_RS_UPDATE_CHECK, e: process.env.CUA_DRIVER_EMBEDDED } });
if (argv[0] === 'serve') {
  const sock = argOf('--socket');
  try { fs.unlinkSync(sock); } catch {}
  const srv = net.createServer((s) => { try { s.end(); } catch {} });
  srv.listen(sock);
  process.on('SIGTERM', () => { try { srv.close(); } catch {} try { fs.unlinkSync(sock); } catch {} process.exit(0); });
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}
if (argv[0] === 'mcp') {
  let buf = '';
  const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  process.stdin.on('data', (c) => {
    buf += c.toString();
    let i;
    while ((i = buf.indexOf('\\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      let m; try { m = JSON.parse(line); } catch { continue; }
      if (m.id === undefined) continue;
      if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake', version: '1' } } });
      else if (m.method === 'tools/call') {
        const mode = process.env.CUA_FAKE_PROBE_MODE || 'json';
        if (mode === 'text') send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'FAKE_DRIVER_TOOL_OK' }], isError: false } });
        else if (mode === 'error') send({ jsonrpc: '2.0', id: m.id, result: { isError: true, content: [{ type: 'text', text: 'denied' }] } });
        else if (mode === 'nested') send({ jsonrpc: '2.0', id: m.id, result: { structuredContent: { accessibility: false, screen_recording: false, source: { responsible_bundle_id: 'com.apple.Terminal', responsible_executable: '/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal' } } } });
        else if (mode === 'textjson') send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: JSON.stringify({ accessibility: true, screenRecording: true, source: {} }) }] } });
        else send({ jsonrpc: '2.0', id: m.id, result: { structuredContent: { accessibility: true, screen_recording: false, source: { responsible_bundle_id: 'com.claudegui.desktop', responsible_executable: '/Applications/CC-GUI.app/Contents/MacOS/claude-gui' } } } });
      } else send({ jsonrpc: '2.0', id: m.id, result: {} });
    }
  });
  process.stdin.on('end', () => process.exit(0));
  await new Promise(() => {});
}
`);
chmodSync(FAKE, 0o755);
// r250 安全修复(第 2/3 轮):驱动环境除 CUA_FAKE_ 夹具命名空间外不透传 CUA_ 键;假驱动需要的开关经 extraEnv 显式传入(生产不传)。
const MODE_ENV = (mode, recFile) => ({
  env: process.env,
  extraEnv: { CUA_FAKE_PROBE_MODE: mode || '', CUA_FAKE_RECORD: recFile || '' },
});

await check('P1', 'appNameFromExecutable:取最内层 *.app 名字(去 .app)', async () => {
  assert.equal(doc.appNameFromExecutable('/Applications/CC-GUI.app/Contents/MacOS/claude-gui'), 'CC-GUI');
  assert.equal(doc.appNameFromExecutable('/a/Outer.app/b/Inner.app/Contents/MacOS/x'), 'Inner');
  assert.equal(doc.appNameFromExecutable('/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal'), 'Terminal');
  assert.equal(doc.appNameFromExecutable('/usr/local/bin/node'), '');
  assert.equal(doc.appNameFromExecutable(''), '');
  assert.equal(doc.appNameFromExecutable(null), '');
  assert.equal(doc.appNameFromExecutable('C:\\Apps\\Foo.exe'), '');
});

await check('P2', 'hostAppFromSource / fallbackHostApp:真实 App 名、bundleId 回退', async () => {
  const fb = { bundleId: 'com.claudegui.desktop', executable: '/usr/local/bin/node', name: 'com.claudegui.desktop' };
  assert.deepEqual(doc.hostAppFromSource({
    responsible_bundle_id: 'com.claudegui.desktop',
    responsible_executable: '/Applications/CC-GUI.app/Contents/MacOS/claude-gui',
  }, fb), { bundleId: 'com.claudegui.desktop', executable: '/Applications/CC-GUI.app/Contents/MacOS/claude-gui', name: 'CC-GUI' });
  assert.deepEqual(doc.hostAppFromSource({ responsible_bundle_id: 'com.apple.Terminal' }, fb),
    { bundleId: 'com.apple.Terminal', executable: fb.executable, name: 'com.apple.Terminal' });
  assert.deepEqual(doc.hostAppFromSource({ responsible_executable: '/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal' }, fb),
    { bundleId: fb.bundleId, executable: '/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal', name: 'Terminal' });
  assert.equal(doc.hostAppFromSource({}, fb), fb);
  assert.equal(doc.hostAppFromSource(null, fb), fb);
  const a = doc.fallbackHostApp({ execPath: '/Applications/CC-GUI.app/Contents/MacOS/claude-gui', platform: 'darwin' });
  assert.equal(a.name, 'CC-GUI');
  assert.equal(typeof a.bundleId, 'string');
  assert.equal(a.executable, '/Applications/CC-GUI.app/Contents/MacOS/claude-gui');
  const b = doc.fallbackHostApp({ execPath: '/usr/local/bin/node', platform: 'darwin', hostBundleId: 'com.claudegui.desktop' });
  assert.deepEqual(b, { bundleId: 'com.claudegui.desktop', executable: '/usr/local/bin/node', name: 'com.claudegui.desktop' });
});

await check('P3', 'parseCheckPermissionsResult:structuredContent / 文本 JSON / camelCase / isError / 缺字段', async () => {
  const ok = doc.parseCheckPermissionsResult({ structuredContent: { accessibility: true, screen_recording: false, source: { a: 1 } } });
  assert.deepEqual(ok, { accessibility: true, screenRecording: false, source: { a: 1 } });
  assert.deepEqual(doc.parseCheckPermissionsResult({ content: [{ type: 'text', text: JSON.stringify({ accessibility: true, screenRecording: true }) }] }),
    { accessibility: true, screenRecording: true, source: null });
  assert.equal(doc.parseCheckPermissionsResult({ result: { content: [{ text: 'FAKE_DRIVER_TOOL_OK' }] }, structuredContent: undefined, accessibility: undefined }), null);
  assert.equal(doc.parseCheckPermissionsResult({ content: [{ type: 'text', text: 'FAKE_DRIVER_TOOL_OK' }] }), null);
  assert.equal(doc.parseCheckPermissionsResult({ isError: true, structuredContent: { accessibility: true, screen_recording: true } }), null);
  assert.equal(doc.parseCheckPermissionsResult({ structuredContent: { accessibility: true } }), null);
  assert.equal(doc.parseCheckPermissionsResult({ structuredContent: { screen_recording: true } }), null);
  assert.equal(doc.parseCheckPermissionsResult(null), null);
  assert.equal(doc.parseCheckPermissionsResult('x'), null);
});

const ROOT = join(TMP, 'probe-root');
mkdirSync(ROOT, { recursive: true });
const recFile = join(TMP, 'rec.jsonl');
const recs = () => { try { return readFileSync(recFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const resetRec = () => { try { writeFileSync(recFile, ''); } catch { /* ignore */ } };

await check('P4', 'probePermissions:假驱动返回 check_permissions JSON → ok:true;清理临时目录与进程;三开关为 0;socket 路径 < 104 字节', async () => {
  resetRec();
  const res = await doc.probePermissions({ driverPath: FAKE, ...MODE_ENV('json', recFile), tmpRoot: ROOT, timeoutMs: 4000 });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.accessibility, true);
  assert.equal(res.screenRecording, false);
  assert.equal(res.source.responsible_bundle_id, 'com.claudegui.desktop');
  assert.deepEqual(readdirSync(ROOT), [], '临时探测目录应清理干净');
  const list = recs();
  const serve = list.find((r) => r.kind === 'serve');
  const mcp = list.find((r) => r.kind === 'mcp');
  assert.ok(serve && mcp, '应分别派生 serve 与 mcp');
  for (const r of [serve, mcp]) {
    assert.equal(r.env.t, '0', 'CUA_TELEMETRY_ENABLED=0');
    assert.equal(r.env.r, '0', 'CUA_DRIVER_RS_TELEMETRY_ENABLED=0');
    assert.equal(r.env.u, '0', 'CUA_DRIVER_RS_UPDATE_CHECK=0');
  }
  assert.equal(serve.env.e, '1');
  const sockArg = serve.argv[serve.argv.indexOf('--socket') + 1];
  assert.ok(Buffer.byteLength(sockArg, 'utf8') < 104, `套接字路径须 <104 字节:${sockArg}`);
  assert.ok(sockArg.startsWith(ROOT), '临时 socket 在指定临时目录下,不碰真实 runtimeDir');
  assert.ok(serve.argv.includes('--capability-manifest'));
});

await check('P5', 'probePermissions:假驱动返回非 JSON / isError / 不存在驱动 → ok:false 回退,同样清理干净', async () => {
  for (const mode of ['text', 'error']) {
    resetRec();
    const res = await doc.probePermissions({ driverPath: FAKE, ...MODE_ENV(mode, recFile), tmpRoot: ROOT, timeoutMs: 3000 });
    assert.equal(res.ok, false, `${mode} 应失败回退`);
    assert.equal(typeof res.error, 'string');
    assert.deepEqual(readdirSync(ROOT), [], `${mode}:临时目录应清理`);
  }
  const missing = await doc.probePermissions({ driverPath: join(TMP, 'no-such-driver'), tmpRoot: ROOT, timeoutMs: 1500 });
  assert.equal(missing.ok, false);
  assert.deepEqual(readdirSync(ROOT), []);
});

await check('P6', 'probePermissions:文本 JSON 与 nested 模式;mcp 进程退出后不残留', async () => {
  const a = await doc.probePermissions({ driverPath: FAKE, ...MODE_ENV('nested', recFile), tmpRoot: ROOT, timeoutMs: 4000 });
  assert.equal(a.ok, true);
  assert.equal(a.accessibility, false);
  assert.equal(a.screenRecording, false);
  assert.equal(a.source.responsible_bundle_id, 'com.apple.Terminal');
  const b = await doc.probePermissions({ driverPath: FAKE, ...MODE_ENV('textjson', recFile), tmpRoot: ROOT, timeoutMs: 4000 });
  assert.equal(b.ok, true);
  assert.equal(b.accessibility, true);
  assert.equal(b.screenRecording, true);
  assert.deepEqual(readdirSync(ROOT), []);
});

await check('P7', '控制层探测单飞:并发 refreshPermissions 只探一次;失败保留上次成功值', async () => {
  let calls = 0;
  let mode = 'ok1';
  const ctl = controlMod.createComputerUseControl({
    platform: 'darwin',
    manager: { lockStatus: () => ({ held: true, lockedByOther: null }) },
    resolveDriver: async () => ({ path: '/fake', source: 'override', version: '0.76.7', expectedVersion: '0.76.7', versionMismatch: false, invalidReason: null }),
    probePermissions: async () => {
      calls += 1;
      await sleep(30);
      if (mode === 'fail') return { ok: false, error: 'x' };
      if (mode === 'ok2') return { ok: true, accessibility: true, screenRecording: true, source: null };
      return { ok: true, accessibility: true, screenRecording: false, source: { responsible_bundle_id: 'com.claudegui.desktop', responsible_executable: '/Applications/CC-GUI.app/Contents/MacOS/claude-gui' } };
    },
    registerShutdownTask: null,
    execPath: '/Applications/CC-GUI.app/Contents/MacOS/claude-gui',
    hostBundleId: 'com.claudegui.desktop',
  });
  const [a, b] = await Promise.all([ctl.refreshPermissions(), ctl.refreshPermissions()]);
  assert.equal(calls, 1, '并发只探一次');
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  const s1 = await ctl.status();
  assert.deepEqual(s1.permissions, { accessibility: true, screenRecording: false, hostApp: { bundleId: 'com.claudegui.desktop', executable: '/Applications/CC-GUI.app/Contents/MacOS/claude-gui', name: 'CC-GUI' } });
  mode = 'fail';
  await ctl.refreshPermissions();
  const s2 = await ctl.status();
  assert.deepEqual(s2.permissions, s1.permissions, '探测失败保留上次成功值');
  mode = 'ok2';
  await ctl.refreshPermissions();
  const s3 = await ctl.status();
  assert.equal(s3.permissions.screenRecording, true);
  assert.equal(s3.permissions.hostApp.name, 'CC-GUI', 'source 缺失时 hostApp 用回退值');
});

console.log(`\ncheck-r250-cu-doctor: ${passed} passed, ${failed} failed`);
try { rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
process.exit(failed ? 1 : 0);
