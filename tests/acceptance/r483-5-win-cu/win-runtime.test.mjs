// r483-5-win-cu 验收测试（B01–B11）：Windows 系统命令路径安全、PID 校验、进程启动时间/路径/进程树终止与 CuRuntimeManager 残留清理。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadModule, requireExport, makeTempDir } from './helpers/module-loader.mjs';

test('B01 路径安全: winSystemRoot / powershellExePath / taskkillExePath 校验与回退', async () => {
  const mod = await loadModule('server/utils/win-cmd.js');
  const winSystemRoot = requireExport(mod, 'winSystemRoot', 'server/utils/win-cmd.js');
  const powershellExePath = requireExport(mod, 'powershellExePath', 'server/utils/win-cmd.js');
  const taskkillExePath = requireExport(mod, 'taskkillExePath', 'server/utils/win-cmd.js');

  assert.equal(winSystemRoot({ SystemRoot: 'D:\\Win' }), 'D:\\Win');
  assert.equal(winSystemRoot({ SYSTEMROOT: '  E:\\SysWin  ' }), 'E:\\SysWin');
  assert.equal(winSystemRoot({ SystemRoot: 'D:/Win/' }), 'D:\\Win');

  const invalidEnvs = [
    { SystemRoot: 'C:\\Windows\\..\\evil' },
    { SystemRoot: 'C:\\Win"x' },
    { SystemRoot: "C:\\Win'x" },
    { SystemRoot: 'C:\\Win\x00x' },
    { SystemRoot: 'C:\\Win\nx' },
    { SystemRoot: 'relative\\Windows' },
    { SystemRoot: '\\\\server\\share\\Windows' },
    { SystemRoot: '   ' },
    {},
  ];
  for (const env of invalidEnvs) {
    assert.equal(
      winSystemRoot(env),
      'C:\\Windows',
      `非法 env ${JSON.stringify(env)} 必须回退 C:\\Windows`,
    );
  }

  assert.equal(
    powershellExePath({ SystemRoot: 'D:\\Win' }),
    'D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  );
  assert.equal(
    taskkillExePath({ SystemRoot: 'D:\\Win' }),
    'D:\\Win\\System32\\taskkill.exe',
  );
  assert.equal(
    powershellExePath({ SystemRoot: 'C:\\Windows\\..\\evil' }),
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  );
  assert.equal(
    taskkillExePath({ SystemRoot: 'C:\\Win"x' }),
    'C:\\Windows\\System32\\taskkill.exe',
  );
});

test('B02 PID 校验: defaultGetProcessStartTime 与 defaultGetProcessExe 拦截非法 PID 且零子进程调用', async () => {
  const mod = await loadModule('server/computer-use/cu-runtime.js');
  const defaultGetProcessStartTime = requireExport(mod, 'defaultGetProcessStartTime', 'server/computer-use/cu-runtime.js');
  const defaultGetProcessExe = requireExport(mod, 'defaultGetProcessExe', 'server/computer-use/cu-runtime.js');

  const invalidPids = [
    '123; calc',
    true,
    false,
    ' 123 ',
    '0x10',
    '1e3',
    '0123',
    0,
    '0',
    -1,
    '-5',
    1.5,
    4294967296,
    '4294967296',
    NaN,
    Infinity,
    null,
    undefined,
    '',
  ];

  let syncCalls = 0;
  let asyncCalls = 0;
  let readlinkCalls = 0;
  const execFileSync = () => { syncCalls += 1; return '1700000000123'; };
  const execFile = async () => { asyncCalls += 1; return { stdout: 'C:\\app.exe', stderr: '' }; };
  const readlink = async () => { readlinkCalls += 1; return '/usr/bin/node'; };

  for (const pid of invalidPids) {
    const st = defaultGetProcessStartTime(pid, { platform: 'win32', execFileSync });
    assert.equal(st, null, `defaultGetProcessStartTime(${JSON.stringify(pid)}) 应返回 null`);
    const exe = await defaultGetProcessExe(pid, { platform: 'win32', execFile, readlink });
    assert.equal(exe, null, `defaultGetProcessExe(${JSON.stringify(pid)}) 应返回 null`);
  }
  assert.equal(syncCalls, 0, '非法 PID 不得调用 execFileSync');
  assert.equal(asyncCalls, 0, '非法 PID 不得调用 execFile');
  assert.equal(readlinkCalls, 0, '非法 PID 不得调用 readlink');

  // 边界合法 PID 验证：1 与 0xFFFFFFFF 均应通过校验并调用注入函数
  for (const validPid of [1, '1', 0xFFFFFFFF, '4294967295']) {
    assert.equal(defaultGetProcessStartTime(validPid, { platform: 'win32', execFileSync }), 1700000000123);
    assert.equal(await defaultGetProcessExe(validPid, { platform: 'win32', execFile }), 'C:\\app.exe');
  }
  assert.equal(syncCalls, 4);
  assert.equal(asyncCalls, 4);
});

test('B03 启动时间: defaultGetProcessStartTime Windows 正常解析与安全非 shell 参数', async () => {
  const mod = await loadModule('server/computer-use/cu-runtime.js');
  const defaultGetProcessStartTime = requireExport(mod, 'defaultGetProcessStartTime', 'server/computer-use/cu-runtime.js');

  const calls = [];
  const execFileSync = (file, args, opts) => {
    calls.push({ file, args, opts });
    return '\uFEFF1700000000123\r\n';
  };

  const ts = defaultGetProcessStartTime(4321, {
    platform: 'win32',
    execFileSync,
    timeoutMs: 2500,
    env: { SystemRoot: 'D:\\Win' },
  });

  assert.strictEqual(ts, 1700000000123);
  assert.equal(calls.length, 1);
  const { file, args, opts } = calls[0];
  assert.equal(file, 'D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  const epIdx = args.findIndex((a) => /^[-/]ExecutionPolicy$/i.test(String(a)));
  assert.ok(epIdx >= 0 && /^Bypass$/i.test(String(args[epIdx + 1])), `参数应含 -ExecutionPolicy Bypass，实际: ${JSON.stringify(args)}`);
  assert.equal(opts?.windowsHide, true);
  assert.equal(typeof opts?.timeout, 'number');
  assert.ok(Number.isFinite(opts.timeout) && opts.timeout > 0, '必须配置有限正整数超时');
  assert.ok(!opts?.shell, '不得通过 shell 启动');
});

test('B04 启动时间: defaultGetProcessStartTime 空串/非数字/超时安全返回 null 且不抛错', async () => {
  const mod = await loadModule('server/computer-use/cu-runtime.js');
  const defaultGetProcessStartTime = requireExport(mod, 'defaultGetProcessStartTime', 'server/computer-use/cu-runtime.js');

  const badOutputs = ['', '   \r\n', 'not-a-number', '-100', '0', '1700000000123.5', '1700000000123\n999'];
  for (const out of badOutputs) {
    const res = defaultGetProcessStartTime(4321, {
      platform: 'win32',
      execFileSync: () => out,
    });
    assert.strictEqual(res, null, `异常输出 ${JSON.stringify(out)} 应返回 null`);
  }

  const timeoutErr = Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' });
  assert.strictEqual(
    defaultGetProcessStartTime(4321, {
      platform: 'win32',
      execFileSync: () => { throw timeoutErr; },
    }),
    null,
  );
  assert.strictEqual(
    defaultGetProcessStartTime(4321, {
      platform: 'win32',
      execFileSync: () => { throw new Error('process exited'); },
    }),
    null,
  );
});

test('B05 进程路径: defaultGetProcessExe Windows 剥离 \\\\?\\ 前缀与 BOM（兼验对象与字符串返回形态）', async () => {
  const mod = await loadModule('server/computer-use/cu-runtime.js');
  const defaultGetProcessExe = requireExport(mod, 'defaultGetProcessExe', 'server/computer-use/cu-runtime.js');

  const calls = [];
  const exe1 = await defaultGetProcessExe(4321, {
    platform: 'win32',
    env: { SystemRoot: 'D:\\Win' },
    timeoutMs: 3000,
    execFile: async (file, args, opts) => {
      calls.push({ file, args, opts });
      return { stdout: '\uFEFF\\\\?\\C:\\Users\\测试\\cua-driver.exe\r\n', stderr: '' };
    },
  });
  assert.strictEqual(exe1, 'C:\\Users\\测试\\cua-driver.exe');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, 'D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.equal(calls[0].opts?.windowsHide, true);
  assert.ok(typeof calls[0].opts?.timeout === 'number' && calls[0].opts.timeout > 0);
  assert.ok(!calls[0].opts?.shell);

  // 全局注入契约：兼容 Promise 直接 resolve 字符串形态
  const exe2 = await defaultGetProcessExe(4321, {
    platform: 'win32',
    execFile: async () => '\uFEFF  D:\\Apps\\中文目录\\driver.exe  \r\n',
  });
  assert.strictEqual(exe2, 'D:\\Apps\\中文目录\\driver.exe');
});

test('B06 进程路径: defaultGetProcessExe Windows 非法输出（换行/相对/UNC/控制符）或超时返回 null', async () => {
  const mod = await loadModule('server/computer-use/cu-runtime.js');
  const defaultGetProcessExe = requireExport(mod, 'defaultGetProcessExe', 'server/computer-use/cu-runtime.js');

  const badOutputs = [
    '',
    '   \r\n',
    'C:\\App\\a.exe\nC:\\App\\b.exe',
    'relative\\cua-driver.exe',
    '\\\\server\\share\\a.exe',
    '\\\\?\\UNC\\server\\share\\a.exe',
    'C:\\App\\bad\x00.exe',
    'C:\\App\\bad\x07.exe',
  ];
  for (const out of badOutputs) {
    const res = await defaultGetProcessExe(4321, {
      platform: 'win32',
      execFile: async () => ({ stdout: out, stderr: '' }),
    });
    assert.strictEqual(res, null, `非法路径输出 ${JSON.stringify(out)} 应返回 null`);
  }

  const timeoutErr = Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
  const resErr = await defaultGetProcessExe(4321, {
    platform: 'win32',
    execFile: async () => { throw timeoutErr; },
  });
  assert.strictEqual(resErr, null);
});

test('B07 进程树终止: defaultKillProcess Windows 成功经绝对路径 taskkill 终止且不调用 kill', async () => {
  const mod = await loadModule('server/computer-use/cu-runtime.js');
  const defaultKillProcess = requireExport(mod, 'defaultKillProcess', 'server/computer-use/cu-runtime.js');

  const targetPid = 2147483001;
  const selfPid = 2147483099;
  const execCalls = [];
  const killCalls = [];
  defaultKillProcess(targetPid, 'SIGTERM', {
    platform: 'win32',
    selfPid,
    env: { SystemRoot: 'D:\\Win' },
    execFileSync: (file, args, opts) => {
      execCalls.push({ file, args, opts });
      return 'SUCCESS';
    },
    kill: (pid, sig) => { killCalls.push({ pid, sig }); },
  });

  assert.equal(execCalls.length, 1);
  assert.equal(killCalls.length, 0, 'taskkill 成功时不得再调用 kill');
  const { file, args, opts } = execCalls[0];
  assert.equal(file, 'D:\\Win\\System32\\taskkill.exe');
  const pidIdx = args.indexOf('/PID');
  assert.ok(pidIdx >= 0 && String(args[pidIdx + 1]) === String(targetPid), `参数应含 /PID ${targetPid}，实际: ${JSON.stringify(args)}`);
  assert.ok(args.includes('/T'), `参数应含 /T，实际: ${JSON.stringify(args)}`);
  assert.ok(args.includes('/F'), `参数应含 /F，实际: ${JSON.stringify(args)}`);
  assert.equal(opts?.windowsHide, true);
  assert.ok(!opts?.shell);
});

test('B08 存活与防自杀: signal===0 仅调 kill(pid,0)；终止自身 PID 或非法 PID 抛 EINVAL 且零副作用', async () => {
  const mod = await loadModule('server/computer-use/cu-runtime.js');
  const defaultKillProcess = requireExport(mod, 'defaultKillProcess', 'server/computer-use/cu-runtime.js');

  const selfPid = 2147483099;
  const execCalls = [];
  const killCalls = [];
  const execFileSync = (...a) => { execCalls.push(a); };
  const kill = (...a) => { killCalls.push(a); };

  // 存活探测 signal === 0：即使是自身 PID 也只调用 kill(selfPid, 0)，不调 taskkill
  defaultKillProcess(selfPid, 0, { platform: 'win32', selfPid, execFileSync, kill });
  assert.equal(execCalls.length, 0);
  assert.deepEqual(killCalls, [[selfPid, 0]]);

  // 终止自身 PID（数字与字符串形态均应拦截）
  killCalls.length = 0;
  for (const target of [selfPid, String(selfPid)]) {
    assert.throws(
      () => defaultKillProcess(target, 'SIGTERM', { platform: 'win32', selfPid, execFileSync, kill }),
      (err) => err && err.code === 'EINVAL',
      `终止自身 PID (${JSON.stringify(target)}) 必须抛 EINVAL`,
    );
  }
  // 非法 PID
  for (const bad of ['123; calc', 0, -1, 1.5, true, 4294967296, ' 4321 ']) {
    assert.throws(
      () => defaultKillProcess(bad, 'SIGKILL', { platform: 'win32', selfPid, execFileSync, kill }),
      (err) => err && err.code === 'EINVAL',
      `非法 PID (${JSON.stringify(bad)}) 必须抛 EINVAL`,
    );
  }
  assert.equal(execCalls.length, 0, '防自杀与非法 PID 不得调用 taskkill');
  assert.equal(killCalls.length, 0, '防自杀与非法 PID 不得调用 kill');
});

test('B09 终止 errno: taskkill 失败后按 kill(pid,0) 抛出的 ESRCH/EPERM/EINVAL 原样重抛且无二次终止', async () => {
  const mod = await loadModule('server/computer-use/cu-runtime.js');
  const defaultKillProcess = requireExport(mod, 'defaultKillProcess', 'server/computer-use/cu-runtime.js');

  const targetPid = 2147483001;
  const selfPid = 2147483099;
  for (const code of ['ESRCH', 'EPERM', 'EINVAL']) {
    const killCalls = [];
    const expectedErr = Object.assign(new Error(`kill failed: ${code}`), { code });
    assert.throws(
      () => defaultKillProcess(targetPid, 'SIGKILL', {
        platform: 'win32',
        selfPid,
        execFileSync: () => { throw new Error('taskkill exit 128'); },
        kill: (pid, sig) => {
          killCalls.push([pid, sig]);
          throw expectedErr;
        },
        logger: null,
      }),
      (err) => err && err.code === code,
      `应原样重抛错误码 ${code}`,
    );
    assert.deepEqual(killCalls, [[targetPid, 0]], `错误码 ${code} 下不得二次调用终止`);
  }
});

test('B10 终止回退: taskkill 抛 ENOENT 且进程存活时记告警日志并回退 kill(pid, signal)（兼容函数/对象/null logger）', async () => {
  const mod = await loadModule('server/computer-use/cu-runtime.js');
  const defaultKillProcess = requireExport(mod, 'defaultKillProcess', 'server/computer-use/cu-runtime.js');

  const targetPid = 2147483001;
  const selfPid = 2147483099;
  const enoent = Object.assign(new Error('spawnSync taskkill ENOENT'), { code: 'ENOENT' });

  // 1. 函数形态 logger
  const fnLogs = [];
  const killCalls1 = [];
  defaultKillProcess(targetPid, 'SIGKILL', {
    platform: 'win32',
    selfPid,
    execFileSync: () => { throw enoent; },
    kill: (pid, sig) => { killCalls1.push([pid, sig]); },
    logger: (msg) => { fnLogs.push(String(msg)); },
  });
  assert.ok(fnLogs.length >= 1, '函数形态 logger 应收到告警日志');
  assert.deepEqual(killCalls1, [[targetPid, 0], [targetPid, 'SIGKILL']]);

  // 2. 对象形态 logger ({ warn })
  const objWarns = [];
  const killCalls2 = [];
  defaultKillProcess(targetPid, 'SIGKILL', {
    platform: 'win32',
    selfPid,
    execFileSync: () => { throw enoent; },
    kill: (pid, sig) => { killCalls2.push([pid, sig]); },
    logger: { warn: (msg) => { objWarns.push(String(msg)); } },
  });
  assert.ok(objWarns.length >= 1, '对象形态 logger.warn 应收到告警日志');
  assert.deepEqual(killCalls2, [[targetPid, 0], [targetPid, 'SIGKILL']]);

  // 3. null logger 静默忽略不抛 TypeError
  const killCalls3 = [];
  defaultKillProcess(targetPid, 'SIGKILL', {
    platform: 'win32',
    selfPid,
    execFileSync: () => { throw enoent; },
    kill: (pid, sig) => { killCalls3.push([pid, sig]); },
    logger: null,
  });
  assert.deepEqual(killCalls3, [[targetPid, 0], [targetPid, 'SIGKILL']]);
});

test('B11 残留清理: CuRuntimeManager win32 缓存父 PID 启动时间（含 null）、路径规范化匹配与 fail-closed', async () => {
  const mod = await loadModule('server/computer-use/cu-runtime.js');
  const CuRuntimeManager = requireExport(mod, 'CuRuntimeManager', 'server/computer-use/cu-runtime.js');

  const tmp = makeTempDir('r483-b11-');
  try {
    // 场景 1：2 条共用同一复用 backendPid（55001）的陈旧记录：
    //   记录 A（pid 61001）：exe 大小写/斜杠/\\?\/.. 变体但指向同一驱动 → 应终止
    //   记录 B（pid 61002）：取不到 exe（null）→ fail-closed 不杀
    const rtDir1 = path.join(tmp.dir, 'case1', 'cu-runtime');
    const sDir1 = path.join(rtDir1, 's');
    fs.mkdirSync(sDir1, { recursive: true });
    const oldStartIso = '2026-01-01T00:00:00.000Z';
    const reusedStartMs = Date.parse('2026-12-20T00:00:00.000Z');
    const recA = path.join(sDir1, 'sess-aaaa0001.pid');
    const recB = path.join(sDir1, 'sess-bbbb0002.pid');
    fs.writeFileSync(recA, JSON.stringify({
      sessionId: 'sess-a',
      pid: 61001,
      exe: 'C:\\Users\\Test\\bin\\cua-driver.exe',
      startedAt: oldStartIso,
      backendPid: 55001,
      backendStartedAt: oldStartIso,
    }));
    fs.writeFileSync(recB, JSON.stringify({
      sessionId: 'sess-b',
      pid: 61002,
      exe: 'C:\\Users\\Test\\bin\\cua-driver.exe',
      startedAt: oldStartIso,
      backendPid: 55001,
      backendStartedAt: oldStartIso,
    }));

    const alive1 = new Set([55001, 61001, 61002]);
    const startQueries1 = [];
    const killedPids1 = [];
    const mgr1 = new CuRuntimeManager({
      platform: 'win32',
      runtimeDir: rtDir1,
      logger: () => {},
      getProcessStartTime: (pid) => {
        startQueries1.push(pid);
        return pid === 55001 ? reusedStartMs : null;
      },
      getProcessExe: async (pid) => {
        if (pid === 61001) return '\\\\?\\c:/Users/Test/bin/sub/../cua-driver.exe';
        if (pid === 61002) return null;
        return null;
      },
      killProcess: (pid, sig) => {
        if (sig === 0) {
          if (!alive1.has(pid)) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
          return;
        }
        killedPids1.push(pid);
        alive1.delete(pid);
      },
    });

    const summary1 = await mgr1.cleanupStale();
    assert.equal(
      startQueries1.filter((p) => p === 55001).length,
      1,
      `同一轮扫描共用 backendPid=55001 应只查 1 次启动时间，实际 ${startQueries1.length}`,
    );
    assert.deepEqual(killedPids1, [61001], '仅应终止 exe 词法等价的 61001，不得杀 61002 或父进程');
    if (summary1 && typeof summary1 === 'object' && 'killed' in summary1) {
      assert.equal(summary1.killed, 1);
    }
    assert.equal(fs.existsSync(recA), false, '陈旧记录 A 应被清理');
    assert.equal(fs.existsSync(recB), false, '陈旧记录 B 应被清理');

    // 场景 2：父进程启动时间首次返回 null 也缓存不重复查；exe 不一致时不杀（fail-closed）
    const rtDir2 = path.join(tmp.dir, 'case2', 'cu-runtime');
    const sDir2 = path.join(rtDir2, 's');
    fs.mkdirSync(sDir2, { recursive: true });
    fs.writeFileSync(path.join(sDir2, 'sess-cccc0003.pid'), JSON.stringify({
      sessionId: 'sess-c',
      pid: 62001,
      exe: 'C:\\Users\\Test\\bin\\cua-driver.exe',
      startedAt: oldStartIso,
      backendPid: 55002,
      backendStartedAt: oldStartIso,
    }));
    fs.writeFileSync(path.join(sDir2, 'sess-dddd0004.pid'), JSON.stringify({
      sessionId: 'sess-d',
      pid: 62002,
      exe: 'C:\\Users\\Test\\bin\\cua-driver.exe',
      startedAt: oldStartIso,
      backendPid: 55002,
      backendStartedAt: oldStartIso,
    }));

    const alive2 = new Set([55002, 62001, 62002]);
    const startQueries2 = [];
    const killedPids2 = [];
    const mgr2 = new CuRuntimeManager({
      platform: 'win32',
      runtimeDir: rtDir2,
      logger: () => {},
      getProcessStartTime: (pid) => {
        startQueries2.push(pid);
        return null;
      },
      getProcessExe: async () => 'C:\\Windows\\System32\\notepad.exe',
      killProcess: (pid, sig) => {
        if (sig === 0) {
          if (!alive2.has(pid)) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
          return;
        }
        killedPids2.push(pid);
        alive2.delete(pid);
      },
    });
    await mgr2.cleanupStale();
    assert.equal(
      startQueries2.filter((p) => p === 55002).length,
      1,
      'getProcessStartTime 返回 null 也必须缓存，同轮扫描不重复查询',
    );
    assert.deepEqual(killedPids2, [], 'exe 不一致（或无法确认父进程死亡）绝不得误杀');
  } finally {
    tmp.cleanup();
  }
});
