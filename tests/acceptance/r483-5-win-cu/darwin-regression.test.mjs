// r483-5-win-cu 验收测试（B25）：macOS (darwin) 与非 win32 平台无回归守卫。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { loadModule, requireExport } from './helpers/module-loader.mjs';

test('B25 macOS 无回归: listInstalledApps / scanInstalledApps / normalizeAppId / defaultKillProcess / detectWindowsSessionZero', async () => {
  const appsMod = await loadModule('server/computer-use/cu-apps.js');
  const commonMod = await loadModule('server/computer-use/cu-common.js');
  const runtimeMod = await loadModule('server/computer-use/cu-runtime.js');
  const controlMod = await loadModule('server/computer-use/cu-control.js');

  const listInstalledApps = requireExport(appsMod, 'listInstalledApps', 'server/computer-use/cu-apps.js');
  const normalizeAppId = requireExport(commonMod, 'normalizeAppId', 'server/computer-use/cu-common.js');
  const sameAppId = requireExport(commonMod, 'sameAppId', 'server/computer-use/cu-common.js');
  const defaultKillProcess = requireExport(runtimeMod, 'defaultKillProcess', 'server/computer-use/cu-runtime.js');
  const scanInstalledApps = requireExport(controlMod, 'scanInstalledApps', 'server/computer-use/cu-control.js');
  const detectWindowsSessionZero = requireExport(controlMod, 'detectWindowsSessionZero', 'server/computer-use/cu-control.js');

  // 1. darwin listInstalledApps 同步返回 [{ id, name }]（不增加多余键）
  const darwinApps = listInstalledApps({ platform: 'darwin' });
  assert.ok(Array.isArray(darwinApps), 'listInstalledApps(darwin) 应同步返回数组');
  for (const item of darwinApps.slice(0, 20)) {
    assert.deepEqual(Object.keys(item).sort(), ['id', 'name'], `默认 darwin 条目仅应含 id/name，实际: ${JSON.stringify(item)}`);
    assert.equal(typeof item.id, 'string');
    assert.equal(typeof item.name, 'string');
  }

  // scanInstalledApps(darwin) 与 listInstalledApps(darwin) 覆盖同一应用集合且附带 path
  const scanned = scanInstalledApps({ platform: 'darwin' });
  assert.ok(Array.isArray(scanned), 'scanInstalledApps(darwin) 应返回数组');
  assert.deepEqual(
    scanned.map((x) => ({ id: x.id, name: x.name })),
    darwinApps.map((x) => ({ id: x.id, name: x.name })),
    'scanInstalledApps 与 listInstalledApps 在 darwin 下应返回一致的 { id, name } 集合',
  );
  for (const item of scanned.slice(0, 20)) {
    assert.equal(typeof item.path, 'string');
    assert.ok(item.path.length > 0);
  }

  // 2. darwin normalizeAppId / sameAppId 大小写敏感、原样返回
  assert.strictEqual(normalizeAppId('Com.Apple.TextEdit', 'darwin'), 'Com.Apple.TextEdit');
  assert.strictEqual(normalizeAppId('com.apple.TextEdit', 'darwin'), 'com.apple.TextEdit');
  assert.strictEqual(sameAppId('com.apple.TextEdit', 'com.apple.textedit', 'darwin'), false);
  assert.strictEqual(sameAppId('com.apple.TextEdit', 'com.apple.TextEdit', 'darwin'), true);

  // 3. darwin defaultKillProcess 直接发送 POSIX 信号（通过隔离哑巴子进程实测，不调用 taskkill）
  const dummy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000);'], { stdio: 'ignore' });
  const exited = new Promise((resolve) => dummy.once('exit', (code, signal) => resolve({ code, signal })));
  try {
    // 存活探测 signal === 0 不抛错
    defaultKillProcess(dummy.pid, 0);
    // 发送 SIGTERM 直接终止子进程
    defaultKillProcess(dummy.pid, 'SIGTERM');
    const res = await Promise.race([
      exited,
      new Promise((_, rej) => setTimeout(() => rej(new Error('哑巴子进程未在 3s 内响应 SIGTERM 退出')), 3000)),
    ]);
    assert.strictEqual(res.signal, 'SIGTERM', `darwin defaultKillProcess 应直接发 SIGTERM，实际: ${JSON.stringify(res)}`);
  } finally {
    try { dummy.kill('SIGKILL'); } catch { /* ignore */ }
  }

  // 4. 非 win32 平台 detectWindowsSessionZero 恒返回 false 且不启动子进程
  let spyCalls = 0;
  const spyExec = async () => { spyCalls += 1; return { stdout: '0\r\n', stderr: '' }; };
  assert.strictEqual(await detectWindowsSessionZero('darwin', { execFile: spyExec }), false);
  assert.strictEqual(await detectWindowsSessionZero('linux', { execFile: spyExec }), false);
  assert.equal(spyCalls, 0, '非 win32 平台不得启动任何外部子进程');
});
