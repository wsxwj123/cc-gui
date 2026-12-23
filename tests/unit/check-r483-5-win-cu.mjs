#!/usr/bin/env node
// r483-5-win-cu 白盒单元测试:
// 覆盖 win-cmd 路径安全、cu-common 身份归一幂等矩阵与 emitLog、cu-runtime PID 校验/PS 参数/杀树、
// cu-apps PS 脚本静态安全/两阶段预筛/超长汇总日志/缓存隔离与单飞竞态、cu-control 去重与 Session 0 预热、
// 以及 scripts/fetch-cua-driver.mjs 静态参数与超时安全校验。
// 跑法: node tests/unit/check-r483-5-win-cu.mjs
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { powershellExePath, taskkillExePath, winSystemRoot } from '../../server/utils/win-cmd.js';
import { emitLog, normalizeAppId, sameAppId } from '../../server/computer-use/cu-common.js';
import {
  CuRuntimeManager,
  clearProcessStartTimeCacheForTests,
  defaultGetProcessExe,
  defaultGetProcessStartTime,
  defaultGetProcessStartTimeAsync,
  defaultIsProcessAlive,
  defaultKillProcess,
  parseValidPid,
} from '../../server/computer-use/cu-runtime.js';
import {
  clearWindowsAppsCache,
  listInstalledApps,
  listInstalledAppsAsync,
  normalizeWindowsAppEntries,
  parseWindowsAppsJson,
  resolveWindowsApp,
  resolveWindowsAppInput,
} from '../../server/computer-use/cu-apps.js';
import {
  createComputerUseControl,
  detectWindowsSessionZero,
  resetWindowsSessionZeroCacheForTests,
  scanInstalledApps,
} from '../../server/computer-use/cu-control.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

let passed = 0;
let failed = 0;
async function check(id, title, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`ok   ${id} ${title}`);
  } catch (e) {
    failed += 1;
    console.log(`FAIL ${id} ${title}\n     ${e.stack ? e.stack.split('\n').slice(0, 4).join('\n     ') : e.message}`);
  }
}

await check('W01', 'winSystemRoot / powershellExePath / taskkillExePath 边界与穿越/引号/控制符拦截', () => {
  assert.equal(winSystemRoot({ SystemRoot: 'D:\\Win' }), 'D:\\Win');
  assert.equal(winSystemRoot({ SystemRoot: 'D:/Win/' }), 'D:\\Win');
  assert.equal(winSystemRoot({ SystemRoot: 'D:\\Win\\\\\\' }), 'D:\\Win');
  assert.equal(winSystemRoot({ SYSTEMROOT: '  E:\\Windows  ' }), 'E:\\Windows');
  assert.equal(winSystemRoot({ systemroot: 'F:\\WinLower' }), 'F:\\WinLower');
  assert.equal(winSystemRoot({ SystemROOT: 'G:\\WinMixed' }), 'G:\\WinMixed');
  assert.equal(winSystemRoot({ SystemRoot: 'D:\\' }), 'D:\\');

  const badEnvs = [
    null,
    undefined,
    {},
    { SystemRoot: '' },
    { SystemRoot: '   ' },
    { SystemRoot: 123 },
    { SystemRoot: 'C:\\Windows\\..\\evil' },
    { SystemRoot: 'C:/Windows/../evil' },
    { SystemRoot: 'C:\\Windows\\.. \\evil' },
    { SystemRoot: 'C:\\Windows\\...\\evil' },
    { SystemRoot: 'C:\\Windows:evil' },
    { SystemRoot: 'C:\\Windows\\System32::$DATA' },
    { SystemRoot: '..\\Windows' },
    { SystemRoot: 'C:\\Win"x' },
    { SystemRoot: "C:\\Win'x" },
    { SystemRoot: 'C:\\Win\x00x' },
    { SystemRoot: 'C:\\Win\r\nx' },
    { SystemRoot: 'C:\\Win\tx' },
    { SystemRoot: 'C:Windows' },
    { SystemRoot: '\\Windows' },
    { SystemRoot: '\\\\server\\share\\Windows' },
  ];
  for (const env of badEnvs) {
    assert.equal(winSystemRoot(env), 'C:\\Windows', `非法 env 应回退 C:\\Windows: ${JSON.stringify(env)}`);
  }

  assert.equal(
    powershellExePath({ SystemRoot: 'D:/Win/' }),
    'D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  );
  assert.equal(
    taskkillExePath({ SystemRoot: 'D:/Win/' }),
    'D:\\Win\\System32\\taskkill.exe',
  );
  assert.equal(
    powershellExePath({ SystemRoot: 'C:\\Windows\\..\\evil' }),
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  );
});

await check('W02', 'normalizeAppId win32 全输入域反例矩阵严格幂等 + emitLog 兼容契约', () => {
  const cases = [
    ['\\\\?\\C:/App/a.exe. ', 'c:\\app\\a.exe'],
    ['\\\\\\server\\share\\\\a.exe ', '\\\\server\\share\\a.exe'],
    ['\\\\?\\UNC\\s\\x\\a.exe', '\\\\?\\unc\\s\\x\\a.exe'],
    ['C:\\', 'c:'],
    ['a .', 'a'],
    ['a \\', 'a'],
    ['C:\\App\t\\', 'c:\\app'],
    ['\\\\', '\\\\'],
    ['\\\\\\', '\\\\'],
    ['\\', ''],
    ['...', ''],
    [' . \\ . ', ''],
    ['\\\\\\?\\C:\\a.exe', 'c:\\a.exe'],
    ['\\\\?\\\\C:\\a.exe', 'c:\\a.exe'],
    ['\\\\?\\C:\\', 'c:'],
    ['\\\\?\\C:', '\\\\?\\c:'],
    ['\\\\. ', '\\\\'],
    ['C:\\Cafe\u0301\\App.exe', 'c:\\caf\u00e9\\app.exe'],
    ['', ''],
    ['   ', ''],
  ];
  for (const [input, expected] of cases) {
    const once = normalizeAppId(input, 'win32');
    assert.equal(once, expected, `normalizeAppId(${JSON.stringify(input)}) 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(once)}`);
    const twice = normalizeAppId(once, 'win32');
    assert.equal(twice, once, `normalizeAppId 对 ${JSON.stringify(input)} 必须严格幂等`);
  }
  assert.equal(normalizeAppId(null, 'win32'), '');
  assert.equal(normalizeAppId(undefined, 'win32'), '');
  assert.equal(normalizeAppId('com.apple.TextEdit', 'darwin'), 'com.apple.TextEdit');
  assert.equal(sameAppId('\\\\?\\C:/App/a.exe.', 'c:\\app\\a.exe', 'win32'), true);
  assert.equal(sameAppId('', '', 'win32'), false);

  // emitLog 契约
  const fnLogs = [];
  emitLog((m) => fnLogs.push(m), 'warn', 'hello-fn');
  assert.deepEqual(fnLogs, ['hello-fn']);

  const objLogs = [];
  const objLogger = {
    prefix: 'P:',
    warn(m) { objLogs.push(`warn:${this.prefix}${m}`); },
    debug(m) { objLogs.push(`debug:${this.prefix}${m}`); },
  };
  emitLog(objLogger, 'warn', 'w1');
  emitLog(objLogger, 'debug', 'd1');
  assert.deepEqual(objLogs, ['warn:P:w1', 'debug:P:d1']);

  const fallbackLogs = [];
  emitLog({ log(m) { fallbackLogs.push(m); } }, 'warn', 'fb');
  assert.deepEqual(fallbackLogs, ['fb']);

  assert.doesNotThrow(() => {
    emitLog(null, 'warn', 'ignored');
    emitLog(undefined, 'debug', 'ignored');
    emitLog(42, 'warn', 'ignored');
    emitLog({}, 'warn', 'ignored');
    emitLog(() => { throw new Error('boom'); }, 'warn', 'safe');
  });
});

await check('W03', 'parseValidPid 严格上下界与注入拦截', () => {
  assert.equal(parseValidPid(1), 1);
  assert.equal(parseValidPid(4321), 4321);
  assert.equal(parseValidPid(0xFFFFFFFF), 0xFFFFFFFF);
  assert.equal(parseValidPid('1'), 1);
  assert.equal(parseValidPid('4294967295'), 4294967295);

  const invalid = [
    0, -1, 1.5, NaN, Infinity, 0xFFFFFFFF + 1,
    '0', '01', ' 123', '123 ', ' 123 ', '0x10', '1e2', '123; calc', '123\n4', '4294967296',
    true, false, null, undefined, [], {}, Symbol('1'),
  ];
  for (const v of invalid) {
    assert.equal(parseValidPid(v), null, `非法 PID 应返回 null: ${String(v)}`);
  }
});

await check('W04', 'cu-runtime win32 PS 脚本参数安全（无双引号、无 BOM UTF-8、Get-Process 优先 + CIM 回落）与 logger 兼容', async () => {
  const startCalls = [];
  const ms = defaultGetProcessStartTime(4321, {
    platform: 'win32',
    env: { SystemRoot: 'D:\\Win' },
    execFileSync(file, args, opts) {
      startCalls.push({ file, args, opts });
      return '\uFEFF1700000000456\r\n';
    },
  });
  assert.equal(ms, 1700000000456);
  assert.equal(startCalls.length, 1);
  assert.equal(startCalls[0].file, 'D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.deepEqual(startCalls[0].args.slice(0, 5), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command']);
  const startScript = startCalls[0].args[5];
  assert.ok(!startScript.includes('"'), 'PS 脚本不得包含双引号 (W-A7)');
  assert.ok(startScript.startsWith('[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false);'));
  assert.ok(startScript.includes('Get-Process -Id 4321') && startScript.includes('Get-CimInstance Win32_Process'));
  assert.equal(startCalls[0].opts.windowsHide, true);
  assert.equal(startCalls[0].opts.timeout, 3000);

  const exeCalls = [];
  const exe = await defaultGetProcessExe(4321, {
    platform: 'win32',
    env: { SystemRoot: 'D:\\Win' },
    async execFile(file, args, opts) {
      exeCalls.push({ file, args, opts });
      return { stdout: '\uFEFF\\\\?\\C:\\Program Files\\测试\\cua-driver.exe\r\n', stderr: '' };
    },
  });
  assert.equal(exe, 'C:\\Program Files\\测试\\cua-driver.exe');
  assert.equal(exeCalls.length, 1);
  const exeScript = exeCalls[0].args[5];
  assert.ok(!exeScript.includes('"'), 'exe PS 脚本不得包含双引号 (W-A7)');
  assert.ok(exeScript.startsWith('[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false);'));
  assert.ok(exeScript.includes('Get-Process -Id 4321') && exeScript.includes('Get-CimInstance Win32_Process'));
  assert.equal(exeCalls[0].opts.windowsHide, true);

  // 字符串直接返回形态也应兼容
  const exe2 = await defaultGetProcessExe('4321', {
    platform: 'win32',
    async execFile() { return 'C:\\Tools\\cua-driver.exe'; },
  });
  assert.equal(exe2, 'C:\\Tools\\cua-driver.exe');

  // defaultKillProcess logger 抛错时不影响回退 kill
  const killed = [];
  defaultKillProcess(4321, 'SIGTERM', {
    platform: 'win32',
    selfPid: 9999,
    execFileSync() { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
    kill(p, s) { if (s !== 0) killed.push([p, s]); },
    logger() { throw new Error('logger broken'); },
  });
  assert.deepEqual(killed, [[4321, 'SIGTERM']]);
});

await check('W05', 'cu-apps PS 枚举脚本静态安全 + 两阶段预筛/超长汇总日志/阶段2防绕过', async () => {
  const captured = [];
  clearWindowsAppsCache();
  await listInstalledAppsAsync({
    platform: 'win32',
    noCache: true,
    env: { SystemRoot: 'E:\\SysWin' },
    async execFile(file, args, opts) {
      captured.push({ file, args, opts });
      return { stdout: '[]' };
    },
  });
  assert.equal(captured.length, 1);
  assert.equal(captured[0].file, 'E:\\SysWin\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.deepEqual(captured[0].args.slice(0, 5), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command']);
  assert.equal(captured[0].opts.windowsHide, true);
  assert.equal(captured[0].opts.timeout, 15000);
  const psScript = captured[0].args[5];
  assert.ok(!psScript.includes('"'), '枚举 PS 脚本不得含字面双引号 (W-A7)');
  assert.ok(psScript.includes('UTF8Encoding($false)'), '必须设无 BOM UTF-8');
  assert.ok(psScript.includes('ReleaseComObject($sh)'), 'COM 对象 $sh 必须在 finally 释放');
  assert.ok(psScript.includes('ReleaseComObject($sc)'), '快捷方式 COM 对象 $sc 必须在 finally 释放');
  assert.ok(psScript.includes('$max = 2000'), '必须设置 2000 条早停上限');
  assert.ok(psScript.includes('-?\\d+'), '预清洗必须支持负数图标索引');
  const idxDriveCheck = psScript.indexOf("^[A-Za-z]:[\\\\/]");
  const idxAdsCheck = psScript.indexOf(".Substring(2).Contains(':')");
  const idxDotDotCheck = psScript.indexOf("(?:^|[\\\\/])\\.\\.[\\s.]*(?:[\\\\/]|$)");
  const idxTestPathLeaf = psScript.indexOf('Test-Path -LiteralPath $p -PathType Leaf');
  assert.ok(idxDriveCheck > 0 && idxDriveCheck < idxTestPathLeaf, 'Clean-ExePath 必须在 Test-Path 前校验盘符绝对路径');
  assert.ok(idxAdsCheck > 0 && idxAdsCheck < idxTestPathLeaf, 'Clean-ExePath 必须在 Test-Path 前拦截 NTFS ADS 冒号');
  assert.ok(idxDotDotCheck > 0 && idxDotDotCheck < idxTestPathLeaf, 'Clean-ExePath 必须在 Test-Path 前拦截 .. 遍历段');

  // listInstalledAppsAsync 区分空 stdout ''（不缓存）与 '[]'（缓存）
  clearWindowsAppsCache();
  let emptyCalls = 0;
  const emptyExec = async () => {
    emptyCalls += 1;
    if (emptyCalls === 1) return { stdout: '' };
    return { stdout: '[]' };
  };
  assert.deepEqual(await listInstalledAppsAsync({ platform: 'win32', execFile: emptyExec }), []);
  assert.equal(emptyCalls, 1);
  assert.deepEqual(await listInstalledAppsAsync({ platform: 'win32', execFile: emptyExec }), []);
  assert.equal(emptyCalls, 2, '空 stdout 不应写入缓存，第 2 次必须触发查询');
  assert.deepEqual(await listInstalledAppsAsync({ platform: 'win32', execFile: emptyExec }), []);
  assert.equal(emptyCalls, 2, '合法空数组 [] 应写入缓存，第 3 次命中缓存');
  clearWindowsAppsCache();

  // 超长路径汇总日志 + 阶段 2 realpath 绕过拦截（软链指向 unins000.exe 或 .bat）
  const debugLogs = [];
  const fsTouched = [];
  const longPath1 = `C:\\Apps\\${'a'.repeat(205)}\\demo1.exe`;
  const longPath2 = `C:\\Apps\\${'b'.repeat(205)}\\demo2.exe`;
  const entries = [
    { source: 'startmenu', name: 'Long1', path: longPath1 },
    { source: 'startmenu', name: 'Long2', path: longPath2 },
    { source: 'startmenu', name: 'SymlinkToUninst', path: 'C:\\Apps\\fake-app.exe' },
    { source: 'startmenu', name: 'SymlinkToBat', path: 'C:\\Apps\\fake-bat.exe' },
    { source: 'startmenu', name: 'Good App', path: 'C:\\Apps\\good.exe' },
  ];
  const res = normalizeWindowsAppEntries(entries, {
    includePath: true,
    logger: { debug(m) { debugLogs.push(m); } },
    fileExists(p) {
      fsTouched.push(p);
      return true;
    },
    realpath(p) {
      if (p.toLowerCase().endsWith('fake-app.exe')) return 'C:\\Apps\\unins000.exe';
      if (p.toLowerCase().endsWith('fake-bat.exe')) return 'C:\\Apps\\script.bat';
      return p;
    },
  });
  assert.deepEqual(res, [{ id: 'C:\\Apps\\good.exe', name: 'Good App', path: 'C:\\Apps\\good.exe' }]);
  assert.equal(fsTouched.some((p) => p.length > 200), false, '超长路径阶段 1 已拦截，不触发文件系统访问');
  assert.equal(debugLogs.length, 1, '超长路径应汇总记 1 条 debug 日志');
  assert.ok(debugLogs[0].includes('skipped 2 windows app(s) exceeding max id length'), debugLogs[0]);

  // parseWindowsAppsJson 边界
  assert.deepEqual(parseWindowsAppsJson(''), []);
  assert.deepEqual(parseWindowsAppsJson('\uFEFF{"path":"C:\\\\a.exe","name":"A"}'), [{ path: 'C:\\a.exe', name: 'A' }]);
  assert.deepEqual(parseWindowsAppsJson('{bad'), []);
});

await check('W06', 'cu-apps 30s TTL 过期刷新、同步/异步缓存隔离与 resolveWindowsAppInput 边界', async () => {
  clearWindowsAppsCache();
  let t = 1_000_000;
  let asyncCalls = 0;
  let syncCalls = 0;
  const asyncExec = async () => {
    asyncCalls += 1;
    return { stdout: JSON.stringify([{ source: 'startmenu', name: `App${asyncCalls}`, path: `C:\\Apps\\app${asyncCalls}.exe` }]) };
  };
  const syncExec = () => {
    syncCalls += 1;
    return JSON.stringify([{ source: 'startmenu', name: 'SyncOnly', path: 'C:\\Apps\\sync.exe' }]);
  };

  const a1 = await listInstalledAppsAsync({ platform: 'win32', execFile: asyncExec, fileExists: () => true, now: () => t });
  assert.equal(asyncCalls, 1);
  assert.equal(a1[0].name, 'App1');

  // 同步版不读写异步缓存
  const s1 = listInstalledApps({ platform: 'win32', execFileSync: syncExec, fileExists: () => true });
  assert.equal(syncCalls, 1);
  assert.equal(s1[0].name, 'SyncOnly');

  // 29s 内仍命中缓存
  t += 29_000;
  const a2 = await listInstalledAppsAsync({ platform: 'win32', execFile: asyncExec, fileExists: () => true, now: () => t });
  assert.equal(asyncCalls, 1);
  assert.equal(a2[0].name, 'App1');

  // 30s 后过期重新查询
  t += 1_500;
  const a3 = await listInstalledAppsAsync({ platform: 'win32', execFile: asyncExec, fileExists: () => true, now: () => t });
  assert.equal(asyncCalls, 2);
  assert.equal(a3[0].name, 'App2');

  // resolveWindowsAppInput 路径形态（. / .. / / / \ / :）与控制符拒绝
  let fsHits = 0;
  const installed = [{ id: 'C:\\Apps\\Demo.exe', name: 'Demo' }];
  for (const bad of ['', '   ', '.', '..', 'a/b', 'a\\b', 'C:rel', 'Demo\u200b']) {
    const r = resolveWindowsAppInput(bad, installed, { fileExists: () => { fsHits += 1; return true; } });
    assert.deepEqual(r, { matches: [], byId: false }, `非法输入 ${JSON.stringify(bad)} 应返空`);
  }
  assert.equal(fsHits, 0, '非法路径形态与控制符输入不得触碰文件系统');
  clearWindowsAppsCache();
});

await check('W07', 'cu-control 删除重复 macOS 扫描实现 + Session 0 参数/预热拒绝不外抛', async () => {
  const controlSrc = readFileSync(join(ROOT, 'server', 'computer-use', 'cu-control.js'), 'utf8');
  assert.equal(controlSrc.includes('const MAC_ROOTS ='), false, 'cu-control.js 不应保留重复 MAC_ROOTS 扫描表');
  assert.equal(controlSrc.includes('readdirSync'), false, 'cu-control.js 不应保留重复 readdirSync 扫描逻辑');
  assert.equal(typeof scanInstalledApps, 'function');

  resetWindowsSessionZeroCacheForTests();
  const psCalls = [];
  const z = await detectWindowsSessionZero('win32', {
    pid: 1234,
    env: { SystemRoot: 'D:\\Win' },
    async execFile(file, args, opts) {
      psCalls.push({ file, args, opts });
      return { stdout: '\uFEFF1\r\n' };
    },
  });
  assert.equal(z, false);
  assert.equal(psCalls.length, 1);
  assert.equal(psCalls[0].file, 'D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.deepEqual(psCalls[0].args, [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '(Get-Process -Id 1234).SessionId',
  ]);
  assert.equal(psCalls[0].opts.windowsHide, true);
  resetWindowsSessionZeroCacheForTests();

  // start() 在 win32 下后台预热 detectSessionZero 即使 reject 也不产生未捕获拒绝
  let preheated = false;
  const ctrl = createComputerUseControl({
    platform: 'win32',
    registerShutdownTask: null,
    legacyMigration: false,
    manager: {
      acquireLock: async () => {},
      lockStatus: () => ({ held: true, lockedByOther: null }),
      cleanupStale: async () => {},
    },
    detectSessionZero: async () => {
      preheated = true;
      throw new Error('preheat boom');
    },
  });
  await ctrl.start();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(preheated, true, 'win32 start() 应触发后台 detectSessionZero 预热');
});

await check('W08', 'scripts/fetch-cua-driver.mjs 静态安全与参数校验（去裸名、环境变量传参、Bypass、超时与 windowsHide）', () => {
  const src = readFileSync(join(ROOT, 'scripts', 'fetch-cua-driver.mjs'), 'utf8');
  assert.ok(src.includes("from '../server/utils/win-cmd.js'"), '应复用 server/utils/win-cmd.js');
  assert.ok(src.includes('winSystemRoot') && src.includes('powershellExePath'), '应使用 winSystemRoot 与 powershellExePath');
  assert.equal(src.includes('shellQuoteWin'), false, '不得再拼接 PowerShell 命令行参数');
  assert.equal(src.includes(": 'tar.exe'"), false, '不得回退裸名 tar.exe');
  assert.equal(src.includes("spawnSync('powershell.exe'"), false, '不得裸名调用 powershell.exe');
  assert.ok(src.includes('AbortSignal.timeout('), '下载请求必须设置有限超时');
  assert.ok(src.includes("'-ExecutionPolicy'") && src.includes("'Bypass'"), 'Expand-Archive 必须带 -ExecutionPolicy Bypass');
  assert.ok(src.includes('[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false);'), 'Expand-Archive 必须设置无 BOM UTF-8 输出编码');
  assert.ok(src.includes("$ErrorActionPreference = 'Stop';"), 'Expand-Archive 命令必须前置 ErrorActionPreference Stop');
  assert.ok(src.includes('$env:CUA_ARCHIVE') && src.includes('$env:CUA_DEST'), '必须经环境变量传递源与目标路径');
  assert.ok(src.includes('CUA_ARCHIVE: archive') && src.includes('CUA_DEST: destDir'), 'spawnSync env 必须注入 CUA_ARCHIVE 与 CUA_DEST');
  assert.ok(src.includes("existsSync('/usr/bin/tar') ? '/usr/bin/tar' : 'tar'"), 'macOS 应优先绝对路径 /usr/bin/tar');
  assert.ok(src.includes('rmSync(destDir, { recursive: true, force: true })') && src.includes('mkdirSync(destDir, { recursive: true })'), 'tar.exe 失败回退前应清空并重建 destDir');
  assert.ok(src.includes('windowsHide: true'), 'Windows 子进程必须设置 windowsHide: true');
  assert.ok(src.includes('timeout: EXTRACT_TIMEOUT_MS'), '解压命令必须设置有限超时');
});

await check('W09', 'NTFS ADS 冒号与尾空白/点遍历段拦截（resolveWindowsApp / normalizeWindowsAppEntries / resolveWindowsAppInput）', () => {
  let fsTouched = 0;
  const spyExists = () => { fsTouched += 1; return true; };
  const spyReal = (p) => { fsTouched += 1; return p; };

  const badPaths = [
    'C:\\Windows\\System32\\cmd.exe::$DATA',
    'C:\\Apps\\demo.exe:stream',
    'C:\\Apps\\sub:dir\\demo.exe',
    'C:\\Apps\\.. \\demo.exe',
    'C:\\Apps\\...\\demo.exe',
    'C:\\Apps\\.. .\\demo.exe',
  ];
  for (const bp of badPaths) {
    assert.equal(resolveWindowsApp(bp, { fileExists: spyExists, realpath: spyReal }).ok, false, `resolveWindowsApp 必须拒 ${bp}`);
    assert.deepEqual(
      resolveWindowsAppInput(bp, [], { fileExists: spyExists, realpath: spyReal }),
      { matches: [], byId: false },
      `resolveWindowsAppInput 必须拒 ${bp}`,
    );
  }
  const normalized = normalizeWindowsAppEntries(
    badPaths.map((p, i) => ({ source: 'startmenu', name: `Bad${i}`, path: p })),
    { fileExists: spyExists, realpath: spyReal },
  );
  assert.deepEqual(normalized, []);
  assert.equal(fsTouched, 0, 'ADS 与遍历段变体必须在内存预筛阶段拦截，零文件系统访问');

  // realpath 返回含 ADS 冒号的路径也必须被拦截
  const viaRealpath = resolveWindowsApp('C:\\Apps\\alias.exe', {
    fileExists: () => true,
    realpath: () => '\\\\?\\C:\\Windows\\System32\\cmd.exe::$DATA',
  });
  assert.equal(viaRealpath.ok, false, 'realpath 返回 ADS 冒号路径必须被拦截');
});

await check('W10', 'defaultGetProcessStartTimeAsync 5s TTL 单飞缓存与 CuRuntimeManager 异步锁/清理路径', async () => {
  clearProcessStartTimeCacheForTests();
  try {
    let clock = 5_000_000;
    let execCalls = 0;
    const execFile = async () => {
      execCalls += 1;
      await new Promise((r) => setTimeout(r, 10));
      return { stdout: '\uFEFF1700000000999\r\n' };
    };
    const [t1, t2] = await Promise.all([
      defaultGetProcessStartTimeAsync(4321, { platform: 'win32', execFile, now: () => clock }),
      defaultGetProcessStartTimeAsync(4321, { platform: 'win32', execFile, now: () => clock }),
    ]);
    assert.equal(t1, 1700000000999);
    assert.equal(t2, 1700000000999);
    assert.equal(execCalls, 1, '并发请求应单飞合并为 1 次');

    // 5s 内命中缓存
    clock += 4000;
    assert.equal(await defaultGetProcessStartTimeAsync(4321, { platform: 'win32', execFile, now: () => clock }), 1700000000999);
    assert.equal(execCalls, 1);

    // 超过 5s 重新查询
    clock += 2000;
    assert.equal(await defaultGetProcessStartTimeAsync(4321, { platform: 'win32', execFile, now: () => clock }), 1700000000999);
    assert.equal(execCalls, 2);

    // noCache 跳过缓存且失败不写缓存
    assert.equal(await defaultGetProcessStartTimeAsync(4321, { platform: 'win32', noCache: true, execFile: async () => { throw new Error('timeout'); } }), null);
    assert.equal(await defaultGetProcessStartTimeAsync(4321, { platform: 'win32', execFile, now: () => clock }), 1700000000999);

    // CuRuntimeManager lockStatusAsync 走异步 getProcessStartTimeAsync，避免同步阻塞
    const tmpDir = mkdtempSync(join(os.tmpdir(), 'cu-r483-lock-'));
    try {
      const rtDir = join(tmpDir, 'cu-runtime');
      mkdirSync(rtDir, { recursive: true });
      const lockIso = '2026-01-01T00:00:00.000Z';
      writeFileSync(join(rtDir, 'lock'), JSON.stringify({ pid: 77889, port: 6677, startedAt: lockIso }));
      let asyncStartCalls = 0;
      let syncStartCalls = 0;
      const mgr = new CuRuntimeManager({
        platform: 'win32',
        runtimeDir: rtDir,
        backendPid: 99999,
        isProcessAlive: (p) => p === 77889,
        getProcessStartTime: () => { syncStartCalls += 1; return Date.parse(lockIso) - 1000; },
        getProcessStartTimeAsync: async () => { asyncStartCalls += 1; return Date.parse(lockIso) - 1000; },
      });
      const st = await mgr.lockStatusAsync();
      assert.equal(st.held, false);
      assert.equal(st.lockedByOther?.pid, 77889);
      assert.equal(asyncStartCalls, 1, 'lockStatusAsync 应使用异步启动时间查询');
      assert.equal(syncStartCalls, 0, 'lockStatusAsync 不应触发同步启动时间查询');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  } finally {
    clearProcessStartTimeCacheForTests();
  }
});

await check('W11', '授权 id 复核（resolveWindowsAppInput / updateGrants）与 sameExecutable 非盘符拒绝 + defaultIsProcessAlive 严检', async () => {
  // defaultIsProcessAlive 使用 parseValidPid 拦截非法输入
  assert.equal(defaultIsProcessAlive('123; calc'), false);
  assert.equal(defaultIsProcessAlive(true), false);
  assert.equal(defaultIsProcessAlive(0), false);
  assert.equal(defaultIsProcessAlive(0xFFFFFFFF + 1), false);

  // resolveWindowsAppInput 在 realpath 展开后超 200 字符或含逗号时拒绝
  const over200Real = `C:\\Expanded\\${'x'.repeat(200)}\\app.exe`;
  assert.deepEqual(
    resolveWindowsAppInput('C:\\Short\\app.exe', [], { fileExists: () => true, realpath: () => over200Real }),
    { matches: [], byId: false },
  );
  assert.deepEqual(
    resolveWindowsAppInput('MyApp', [{ id: 'C:\\Short\\app.exe', name: 'MyApp' }], { fileExists: () => true, realpath: () => 'C:\\Bad,Dir\\app.exe' }),
    { matches: [], byId: false },
  );

  // updateGrants 在 realpath 展开后不合规时抛 400 CU_INVALID_ARGUMENT
  const ctrl = createComputerUseControl({
    platform: 'win32',
    fileExists: () => true,
    realpath: () => over200Real,
  });
  await assert.rejects(
    () => ctrl.updateGrants({ bundleId: 'C:\\Short\\app.exe', granted: true }),
    (e) => e && e.status === 400 && e.code === 'CU_INVALID_ARGUMENT',
  );

  // sameExecutable 在 win32 下对 UNC / 相对路径不判等（fail-closed 不误杀）
  const tmpDir = mkdtempSync(join(os.tmpdir(), 'cu-r483-same-'));
  try {
    const rtDir = join(tmpDir, 'cu-runtime');
    const sDir = join(rtDir, 's');
    mkdirSync(sDir, { recursive: true });
    const oldIso = '2026-01-01T00:00:00.000Z';
    writeFileSync(join(sDir, 'unc-test.pid'), JSON.stringify({
      sessionId: 's-unc',
      pid: 63001,
      exe: '\\\\server\\share\\cua-driver.exe',
      startedAt: oldIso,
      backendPid: 54001,
      backendStartedAt: oldIso,
    }));
    const killed = [];
    const mgr = new CuRuntimeManager({
      platform: 'win32',
      runtimeDir: rtDir,
      logger: () => {},
      isProcessAlive: (p) => p === 63001,
      getProcessExe: async () => '\\\\server\\share\\cua-driver.exe',
      killProcess: (p, sig) => { if (sig !== 0) killed.push(p); },
    });
    const summary = await mgr.cleanupStale();
    assert.equal(summary.killed, 0, '非盘符 UNC 路径不得经 sameExecutable 判等而误杀');
    assert.deepEqual(killed, []);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
