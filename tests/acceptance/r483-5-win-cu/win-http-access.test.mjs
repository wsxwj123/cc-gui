// r483-5-win-cu 验收测试（B19, B20, B21, B23, B24）：Windows 平台 HTTP 端点、cu-access 按名申请/歧义/禁止与 Session 0 联动。
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadModule, requireExport } from './helpers/module-loader.mjs';
import { startWinBackend, sleep } from './helpers/win-backend.mjs';

const plOf = (ev) => (ev && ev.payload) || ev;

test('B19 面板 /apps 与变体撤销: win32 按 normalizeAppId 匹配 granted、升序去重且支持变体撤销', async () => {
  const inst = await startWinBackend('b19', {
    sessionIdOutput: '1\r\n',
    apps: [
      { name: 'Other', path: 'C:\\App\\other.exe', source: 'startmenu' },
      { name: 'Demo', path: 'C:\\App\\demo.exe', source: 'startmenu' },
      { name: 'Demo Dup', path: 'c:/app/demo.exe', source: 'apppaths' },
    ],
    virtualFiles: {
      'C:\\App\\demo.exe': 'C:\\App\\demo.exe',
      'C:\\App\\other.exe': 'C:\\App\\other.exe',
    },
  });
  try {
    const en = await inst.http('POST', '/computer-use/enable', { enabled: true });
    assert.equal(en.status, 200, en.text);
    const token = await inst.grantToken();

    // 以小写正斜杠变体授权 c:/app/demo.exe
    const gr = await inst.http(
      'POST',
      '/computer-use/grants',
      { bundleId: 'c:/app/demo.exe', name: 'Demo', granted: true },
      { token },
    );
    assert.equal(gr.status, 200, gr.text);

    const res = await inst.http('GET', '/computer-use/apps');
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body?.ok, true);
    assert.ok(Array.isArray(res.body?.apps), 'apps 应为数组');
    assert.equal(res.body.apps.length, 2, `去重后应有 2 条，实际: ${JSON.stringify(res.body.apps)}`);

    // 按 bundleId 升序
    const ids = res.body.apps.map((a) => a.bundleId);
    const sorted = [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    assert.deepEqual(ids, sorted, 'apps 必须按 bundleId 升序排列');

    const demo = res.body.apps.find((a) => a.bundleId.toLowerCase().endsWith('demo.exe'));
    const other = res.body.apps.find((a) => a.bundleId.toLowerCase().endsWith('other.exe'));
    assert.ok(demo, '应包含 demo.exe');
    assert.ok(other, '应包含 other.exe');
    assert.strictEqual(demo.granted, true);
    assert.strictEqual(demo.name, 'Demo');
    assert.strictEqual(other.granted, false);

    // 撤销支持 Windows 大小写 / 斜杠 / \\?\ 变体匹配
    const rev = await inst.http(
      'POST',
      '/computer-use/grants',
      { bundleId: '\\\\?\\C:\\APP\\DEMO.EXE', granted: false },
    );
    assert.equal(rev.status, 200, rev.text);

    const afterRev = await inst.http('GET', '/computer-use/apps');
    assert.equal(afterRev.status, 200);
    const demoAfter = afterRev.body.apps.find((a) => a.bundleId.toLowerCase().endsWith('demo.exe'));
    assert.strictEqual(demoAfter?.granted, false, '变体撤销后 demo.exe 应变为 granted: false');
  } finally {
    await inst.stop();
  }
});

test('B20 面板 /app-info: 大小写斜杠不敏感匹配友好名、空/超长 400、非法形态不触碰文件系统', async () => {
  const inst = await startWinBackend('b20', {
    sessionIdOutput: '1\r\n',
    apps: [
      { name: 'Demo 应用', path: 'C:\\App\\Demo.exe', source: 'startmenu' },
    ],
    virtualFiles: {
      'C:\\App\\Demo.exe': 'C:\\App\\Demo.exe',
    },
  });
  try {
    const info = await inst.http('GET', `/computer-use/app-info?bundleId=${encodeURIComponent('c:/app/demo.exe')}`);
    assert.equal(info.status, 200, info.text);
    assert.deepEqual(info.body, {
      ok: true,
      bundleId: 'c:/app/demo.exe',
      installed: true,
      name: 'Demo 应用',
      path: 'C:\\App\\Demo.exe',
    });

    // 空串与超 200 字符返回 400 CU_INVALID_ARGUMENT
    const emptyRes = await inst.http('GET', '/computer-use/app-info?bundleId=');
    assert.equal(emptyRes.status, 400, emptyRes.text);
    assert.strictEqual(emptyRes.body?.code, 'CU_INVALID_ARGUMENT');

    const longId = `C:\\${'a'.repeat(200)}.exe`;
    const longRes = await inst.http('GET', `/computer-use/app-info?bundleId=${encodeURIComponent(longId)}`);
    assert.equal(longRes.status, 400, longRes.text);
    assert.strictEqual(longRes.body?.code, 'CU_INVALID_ARGUMENT');

    // 非法形态返回 installed: false 且不触碰文件系统
    inst.clearFsLog();
    for (const badId of ['C:\\App\\..\\evil.exe', '\\\\server\\share\\x.exe', 'relative\\a.exe']) {
      const badRes = await inst.http('GET', `/computer-use/app-info?bundleId=${encodeURIComponent(badId)}`);
      assert.equal(badRes.status, 200, badRes.text);
      assert.strictEqual(badRes.body?.installed, false, `${badId} 应返回 installed: false`);
    }
    const touched = inst.readFsLog();
    assert.equal(touched.length, 0, `非法形态不得触碰文件系统，实际记录: ${JSON.stringify(touched)}`);
  } finally {
    await inst.stop();
  }
});

test('B21 按名申请: win32 cu-access 收到应用名唯一命中并二次存在性核实后弹确认卡', async () => {
  const chromeExe = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  const inst = await startWinBackend('b21', {
    sessionIdOutput: '1\r\n',
    apps: [
      { name: 'Google Chrome', path: chromeExe, source: 'startmenu' },
    ],
    virtualFiles: {
      [chromeExe]: chromeExe,
    },
  });
  let ws = null;
  let client = null;
  try {
    const en = await inst.http('POST', '/computer-use/enable', { enabled: true });
    assert.equal(en.status, 200, en.text);

    const sess = await inst.startAccessSession('b21');
    client = sess.client;
    ws = inst.wsEvents();
    await ws.ready;

    const reqPromise = client.callTool('request_access', { apps: ['google chrome'], reason: '打开网页' }, 25_000);
    const outcome = await Promise.race([
      ws.waitFor((e) => e.type === 'cu:access-request' && plOf(e)?.reason === '打开网页', 10_000)
        .then((ev) => ({ kind: 'event', ev })),
      reqPromise.then((early) => ({ kind: 'early', early })),
    ]);
    assert.equal(
      outcome.kind,
      'event',
      `应弹确认卡而不是提前返回: ${JSON.stringify(outcome.early)}`,
    );
    const ev = outcome.ev;
    assert.ok(ev, '应推送 cu:access-request 确认卡事件');
    const pl = plOf(ev);
    assert.deepEqual(pl.items, [
      { kind: 'app', id: chromeExe, name: 'Google Chrome', forbidden: null },
    ]);

    // 拒绝收尾，释放挂起 RPC
    const denyRes = await inst.http('POST', `/computer-use/access/respond/${pl.id}`, { decision: 'deny' });
    assert.equal(denyRes.status, 200, denyRes.text);
    const toolRes = await reqPromise;
    assert.notEqual(toolRes?.isError, true);
  } finally {
    ws?.close();
    client?.close();
    await inst.stop();
  }
});

test('B23 歧义与禁止: 同名双路径返回 not_found 并列完整路径；Windows PowerShell 返回 forbidden 且均不弹卡', async () => {
  const toolA = 'C:\\ToolsA\\tool.exe';
  const toolB = 'C:\\ToolsB\\tool.exe';
  const psExe = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const inst = await startWinBackend('b23', {
    sessionIdOutput: '1\r\n',
    apps: [
      { name: 'My Tool', path: toolA, source: 'startmenu' },
      { name: 'My Tool', path: toolB, source: 'startmenu' },
      { name: 'Windows PowerShell', path: psExe, source: 'builtin' },
    ],
    virtualFiles: {
      [toolA]: toolA,
      [toolB]: toolB,
      [psExe]: psExe,
    },
  });
  let ws = null;
  let client = null;
  try {
    const en = await inst.http('POST', '/computer-use/enable', { enabled: true });
    assert.equal(en.status, 200, en.text);

    const sess = await inst.startAccessSession('b23');
    client = sess.client;
    ws = inst.wsEvents();
    await ws.ready;

    const beforeCount = ws.events.filter((e) => e.type === 'cu:access-request').length;

    // 1. 同名歧义：不弹卡、返回 not_found、文本包含两条完整路径
    const ambig = await client.callTool('request_access', { apps: ['My Tool'], reason: '测试同名歧义' }, 15_000);
    const ambigText = ambig?.content?.[0]?.text || '';
    assert.strictEqual(
      ambig?.structuredContent?.denied?.[0]?.reason,
      'not_found',
      `歧义应返回 not_found，实际: ${JSON.stringify(ambig)}`,
    );
    assert.ok(ambigText.includes(toolA), `返回文本应包含候选路径 ${toolA}，实际: ${ambigText}`);
    assert.ok(ambigText.includes(toolB), `返回文本应包含候选路径 ${toolB}，实际: ${ambigText}`);

    // 2. 禁止应用（Windows PowerShell → powershell.exe）：不弹卡、返回 forbidden
    const forb = await client.callTool('request_access', { apps: ['Windows PowerShell'], reason: '测试禁止项' }, 15_000);
    assert.strictEqual(
      forb?.structuredContent?.denied?.[0]?.reason,
      'forbidden',
      `Windows PowerShell 应返回 forbidden，实际: ${JSON.stringify(forb)}`,
    );

    await sleep(300);
    const afterCount = ws.events.filter((e) => e.type === 'cu:access-request').length;
    assert.equal(afterCount, beforeCount, '歧义与禁止应用均不得弹确认卡');
  } finally {
    ws?.close();
    client?.close();
    await inst.stop();
  }
});

test('B24 Session 0: detectWindowsSessionZero 校验/负结果不缓存/正结果缓存/单飞 及 /status /doctor 联动', async () => {
  const mod = await loadModule('server/computer-use/cu-control.js');
  const detectWindowsSessionZero = requireExport(mod, 'detectWindowsSessionZero', 'server/computer-use/cu-control.js');
  const resetWindowsSessionZeroCacheForTests = requireExport(mod, 'resetWindowsSessionZeroCacheForTests', 'server/computer-use/cu-control.js');

  resetWindowsSessionZeroCacheForTests();
  try {
    // 1. 非法 pid：直接返回 false，零子进程调用，不写缓存
    let badPidCalls = 0;
    const badRes = await detectWindowsSessionZero('win32', {
      pid: '123; calc',
      execFile: async () => { badPidCalls += 1; return { stdout: '0\r\n', stderr: '' }; },
    });
    assert.strictEqual(badRes, false);
    assert.equal(badPidCalls, 0, '非法 pid 不得启动子进程');

    // 2. 依次返回 ""、"abc"、"0\r\n"：前两次不写缓存，第三次返回 true 并写缓存
    const outputs = ['', 'abc', '0\r\n'];
    let callIdx = 0;
    const execSeq = async () => {
      const out = outputs[callIdx] ?? '1\r\n';
      callIdx += 1;
      return { stdout: out, stderr: '' };
    };
    assert.strictEqual(await detectWindowsSessionZero('win32', { pid: 4321, execFile: execSeq }), false);
    assert.strictEqual(await detectWindowsSessionZero('win32', { pid: 4321, execFile: execSeq }), false);
    assert.strictEqual(await detectWindowsSessionZero('win32', { pid: 4321, execFile: execSeq }), true);
    assert.equal(callIdx, 3);

    // 命中缓存（不再触发 execFile）
    assert.strictEqual(await detectWindowsSessionZero('win32', { pid: 4321, execFile: execSeq }), true);
    assert.equal(callIdx, 3, '有效结果应被缓存');

    // 3. 并发单飞合并（非 0 正整数返回 false 并缓存）
    resetWindowsSessionZeroCacheForTests();
    let inflightCalls = 0;
    const execOne = async () => {
      inflightCalls += 1;
      await sleep(20);
      return { stdout: '\uFEFF1\r\n', stderr: '' };
    };
    const [s1, s2] = await Promise.all([
      detectWindowsSessionZero('win32', { pid: 4321, execFile: execOne }),
      detectWindowsSessionZero('win32', { pid: 4321, execFile: execOne }),
    ]);
    assert.strictEqual(s1, false);
    assert.strictEqual(s2, false);
    assert.equal(inflightCalls, 1, '并发探测必须单飞合并为 1 次 execFile');
  } finally {
    resetWindowsSessionZeroCacheForTests();
  }

  // 4. HTTP 端点联动：win32 处于 Session 0 且驱动有效未锁定时
  const inst = await startWinBackend('b24', {
    sessionIdOutput: '0\r\n',
    apps: [],
    virtualFiles: {},
  });
  try {
    const st = await inst.http('GET', '/computer-use/status');
    assert.equal(st.status, 200, st.text);
    assert.strictEqual(st.body?.sessionZero, true);
    assert.strictEqual(st.body?.reason, 'CU_SESSION_ZERO');

    const doc = await inst.http('POST', '/computer-use/doctor');
    assert.equal(doc.status, 200, doc.text);
    assert.strictEqual(doc.body?.ok, false);
    assert.strictEqual(doc.body?.checks?.interactiveSession?.ok, false);
  } finally {
    await inst.stop();
  }
});
