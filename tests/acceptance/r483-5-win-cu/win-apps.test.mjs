// r483-5-win-cu 验收测试（B12–B18, B22）：Windows 应用身份归一、应用列表清洗/预筛、异步缓存/单飞竞态与按名解析。
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadModule, requireExport } from './helpers/module-loader.mjs';

function makeDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('B12 身份归一: normalizeAppId 与 sameAppId Windows 规则及严格幂等性', async () => {
  const mod = await loadModule('server/computer-use/cu-common.js');
  const normalizeAppId = requireExport(mod, 'normalizeAppId', 'server/computer-use/cu-common.js');
  const sameAppId = requireExport(mod, 'sameAppId', 'server/computer-use/cu-common.js');

  const vectors = [
    ['\\\\?\\C:/App/a.exe. ', 'c:\\app\\a.exe'],
    ['\\\\\\server\\share\\\\a.exe ', '\\\\server\\share\\a.exe'],
    ['\\\\?\\UNC\\s\\x\\a.exe', '\\\\?\\unc\\s\\x\\a.exe'],
    ['C:\\', 'c:'],
    ['a .', 'a'],
    ['a \\', 'a'],
    ['C:\\App\t\\', 'c:\\app'],
    ['\\\\', '\\\\'],
    ['...', ''],
    ['\\\\\\?\\C:\\a.exe', 'c:\\a.exe'],
    ['   ', ''],
    ['C:\\cafe\u0301.exe', 'c:\\caf\u00e9.exe'],
  ];

  for (const [input, expected] of vectors) {
    const out = normalizeAppId(input, 'win32');
    assert.strictEqual(out, expected, `normalizeAppId(${JSON.stringify(input)}, 'win32')`);
    assert.strictEqual(
      normalizeAppId(out, 'win32'),
      out,
      `必须严格幂等: 二次调用输入 ${JSON.stringify(out)}`,
    );
  }

  for (const nonStr of [null, undefined, 123, {}]) {
    assert.strictEqual(normalizeAppId(nonStr, 'win32'), '');
  }

  assert.strictEqual(sameAppId('C:/App/A.EXE', '\\\\?\\c:\\app\\a.exe ', 'win32'), true);
  assert.strictEqual(sameAppId('C:\\cafe\u0301.exe', 'c:/caf\u00e9.exe', 'win32'), true);
  assert.strictEqual(sameAppId('', '', 'win32'), false);
  assert.strictEqual(sameAppId('...', '', 'win32'), false);
  assert.strictEqual(sameAppId('C:\\a.exe', 'C:\\b.exe', 'win32'), false);
});

test('B13 图标索引与预筛: normalizeWindowsAppEntries 剥引号/图标索引、零 FS 触碰非法项、保留禁止应用', async () => {
  const mod = await loadModule('server/computer-use/cu-apps.js');
  const normalizeWindowsAppEntries = requireExport(mod, 'normalizeWindowsAppEntries', 'server/computer-use/cu-apps.js');

  const over200 = `C:\\${'a'.repeat(200)}.exe`;
  const entries = [
    { name: 'Foo', path: '"C:\\App\\foo.exe",-101', source: 'uninstall' },
    { name: 'Bar', path: 'C:\\App\\bar.exe , 0', source: 'uninstall' },
    { name: 'UncApp', path: '\\\\server\\share\\x.exe', source: 'uninstall' },
    { name: 'Traversal', path: 'C:\\App\\..\\evil.exe', source: 'uninstall' },
    { name: 'Uninstaller', path: 'C:\\App\\unins000.exe', source: 'uninstall' },
    { name: 'UwpHost', path: 'C:\\Windows\\System32\\ApplicationFrameHost.exe', source: 'uninstall' },
    { name: 'Explorer', path: 'C:\\Windows\\explorer.exe', source: 'uninstall' },
    { name: 'CommaPath', path: 'C:\\App,v2\\app.exe', source: 'uninstall' },
    { name: 'TooLong', path: over200, source: 'uninstall' },
    { name: 'CtrlChar', path: 'C:\\App\\bad\x01.exe', source: 'uninstall' },
    { name: 'RelPath', path: 'App\\rel.exe', source: 'uninstall' },
  ];

  const probed = [];
  const fileExists = (p) => { probed.push(String(p)); return true; };
  const realpath = (p) => { probed.push(String(p)); return String(p); };

  const res = normalizeWindowsAppEntries(entries, { fileExists, realpath });
  assert.deepEqual(
    res.map((x) => x.id.toLowerCase()).sort(),
    ['c:\\app\\bar.exe', 'c:\\app\\foo.exe'],
    `应仅保留 foo.exe 与 bar.exe，实际: ${JSON.stringify(res)}`,
  );
  // 默认 includePath: false 不附带 path 键
  for (const item of res) {
    assert.equal(Object.prototype.hasOwnProperty.call(item, 'path'), false);
  }
  // 内存预筛拦截的非法/噪音项绝不触碰文件系统
  for (const bad of ['\\\\server\\share', '..', 'unins000.exe', 'ApplicationFrameHost.exe', 'explorer.exe', 'App,v2', 'a'.repeat(200), '\x01', 'App\\rel.exe']) {
    assert.equal(
      probed.some((p) => p.toLowerCase().includes(bad.toLowerCase())),
      false,
      `非法/噪音项 (${bad}) 不得触发 fileExists/realpath，已触碰: ${JSON.stringify(probed)}`,
    );
  }

  // includePath: true 附带 path === id，且保留常规 Win32 禁止应用（powershell.exe / cmd.exe）
  const withForbidden = normalizeWindowsAppEntries(
    [
      { name: 'Windows PowerShell', path: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', source: 'builtin' },
      { name: 'Command Prompt', path: 'C:\\Windows\\System32\\cmd.exe', source: 'builtin' },
    ],
    { fileExists: () => true, realpath: (p) => p, includePath: true },
  );
  assert.equal(withForbidden.length, 2);
  for (const item of withForbidden) {
    assert.strictEqual(item.path, item.id);
  }
  const ids = withForbidden.map((x) => x.id.toLowerCase());
  assert.ok(ids.some((id) => id.endsWith('\\powershell.exe')));
  assert.ok(ids.some((id) => id.endsWith('\\cmd.exe')));
});

test('B14 中文与零宽噪音: StartMenu 快捷方式经 sanitizeDisplayText 清洗后过滤卸载/帮助/自述', async () => {
  const mod = await loadModule('server/computer-use/cu-apps.js');
  const normalizeWindowsAppEntries = requireExport(mod, 'normalizeWindowsAppEntries', 'server/computer-use/cu-apps.js');

  const entries = [
    { name: '卸载微信', path: 'C:\\WeChat\\a1.exe', source: 'startmenu' },
    { name: '\u200b卸载微信', path: 'C:\\WeChat\\a2.exe', source: 'startmenu' },
    { name: '帮助文档', path: 'C:\\WeChat\\a3.exe', source: 'startmenu' },
    { name: '  Readme First', path: 'C:\\WeChat\\a4.exe', source: 'startmenu' },
    { name: '微信', path: 'C:\\WeChat\\WeChat.exe', source: 'startmenu' },
  ];

  const res = normalizeWindowsAppEntries(entries, {
    fileExists: () => true,
    realpath: (p) => p,
  });

  assert.equal(res.length, 1, `应仅保留微信 1 条，实际: ${JSON.stringify(res)}`);
  assert.strictEqual(res[0].name, '微信');
  assert.strictEqual(res[0].id.toLowerCase(), 'c:\\wechat\\wechat.exe');
});

test('B15 来源优先级与 JSON 解析: startmenu 优先于 apppaths/builtin 且清洗 Bidi/换行显示名', async () => {
  const mod = await loadModule('server/computer-use/cu-apps.js');
  const normalizeWindowsAppEntries = requireExport(mod, 'normalizeWindowsAppEntries', 'server/computer-use/cu-apps.js');
  const parseWindowsAppsJson = requireExport(mod, 'parseWindowsAppsJson', 'server/computer-use/cu-apps.js');

  const res = normalizeWindowsAppEntries(
    [
      { name: 'chrome', path: 'c:/Program Files/Google/Chrome/chrome.exe', source: 'apppaths' },
      { name: 'Google\u202e Chrome\n', path: 'C:\\Program Files\\Google\\Chrome\\chrome.exe', source: 'startmenu' },
      { name: 'Chrome Builtin', path: 'C:\\Program Files\\Google\\Chrome\\chrome.exe', source: 'builtin' },
    ],
    { fileExists: () => true, realpath: (p) => p },
  );

  assert.equal(res.length, 1);
  assert.strictEqual(res[0].name, 'Google Chrome');

  // 附验 parseWindowsAppsJson 容错契约
  assert.deepEqual(parseWindowsAppsJson('\uFEFF{"name":"A","path":"C:\\\\a.exe"}'), [{ name: 'A', path: 'C:\\a.exe' }]);
  assert.deepEqual(parseWindowsAppsJson('\uFEFF[{"name":"A","path":"C:\\\\a.exe"}]'), [{ name: 'A', path: 'C:\\a.exe' }]);
  assert.deepEqual(parseWindowsAppsJson(''), []);
  assert.deepEqual(parseWindowsAppsJson('{not-json'), []);
});

test('B16 异步缓存与 noCache: 并发单飞、30s TTL、includePath 独立投影防污染、noCache 不覆盖缓存、同步不交互缓存', async () => {
  const mod = await loadModule('server/computer-use/cu-apps.js');
  const listInstalledApps = requireExport(mod, 'listInstalledApps', 'server/computer-use/cu-apps.js');
  const listInstalledAppsAsync = requireExport(mod, 'listInstalledAppsAsync', 'server/computer-use/cu-apps.js');
  const clearWindowsAppsCache = requireExport(mod, 'clearWindowsAppsCache', 'server/computer-use/cu-apps.js');

  clearWindowsAppsCache();
  try {
    let clock = 1_000_000;
    const now = () => clock;
    let asyncCalls = 0;
    let payload = JSON.stringify([{ name: 'Alpha', path: 'C:\\App\\alpha.exe', source: 'startmenu' }]);
    const execFile = async () => {
      asyncCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return { stdout: payload, stderr: '' };
    };
    const fileExists = () => true;
    const realpath = (p) => p;

    // 1. 并发调用 2 次 includePath: false → 单飞仅执行 1 次 execFile，均不含 path 键
    const [r1, r2] = await Promise.all([
      listInstalledAppsAsync({ platform: 'win32', includePath: false, execFile, fileExists, realpath, now }),
      listInstalledAppsAsync({ platform: 'win32', includePath: false, execFile, fileExists, realpath, now }),
    ]);
    assert.equal(asyncCalls, 1, '并发请求应单飞合并为 1 次 execFile');
    assert.equal(r1.length, 1);
    assert.equal(r2.length, 1);
    assert.equal(Object.prototype.hasOwnProperty.call(r1[0], 'path'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(r2[0], 'path'), false);
    assert.notEqual(r1, r2, '每次返回必须为独立数组');
    assert.notEqual(r1[0], r2[0], '每次返回元素必须为独立对象');

    // 2. 30s 内调用 includePath: true 并恶意篡改返回值 → 命中缓存且不影响后续调用
    clock += 10_000;
    const r3 = await listInstalledAppsAsync({ platform: 'win32', includePath: true, execFile, fileExists, realpath, now });
    assert.equal(asyncCalls, 1, '30s 内应命中缓存');
    assert.strictEqual(r3[0].path, r3[0].id);
    r3[0].name = 'MUTATED_BY_CALLER';
    r3.push({ id: 'C:\\Evil\\evil.exe', name: 'Evil', path: 'C:\\Evil\\evil.exe' });

    const r3Check = await listInstalledAppsAsync({ platform: 'win32', includePath: false, execFile, fileExists, realpath, now });
    assert.equal(asyncCalls, 1);
    assert.equal(r3Check.length, 1);
    assert.strictEqual(r3Check[0].name, 'Alpha');
    assert.equal(Object.prototype.hasOwnProperty.call(r3Check[0], 'path'), false);

    // 3. noCache: true 独立触发查询且不覆盖既有缓存
    payload = JSON.stringify([{ name: 'Beta', path: 'C:\\App\\beta.exe', source: 'startmenu' }]);
    const rNoCache = await listInstalledAppsAsync({ platform: 'win32', noCache: true, execFile, fileExists, realpath, now });
    assert.equal(asyncCalls, 2, 'noCache: true 应跳过缓存独立发起查询');
    assert.strictEqual(rNoCache[0].name, 'Beta');

    const rAfterNoCache = await listInstalledAppsAsync({ platform: 'win32', execFile, fileExists, realpath, now });
    assert.equal(asyncCalls, 2, '默认缓存版应仍命中原缓存');
    assert.strictEqual(rAfterNoCache[0].name, 'Alpha', 'noCache: true 结果不得覆盖缓存');

    // 4. 同步 listInstalledApps 不读写异步缓存
    const syncRes = listInstalledApps({
      platform: 'win32',
      execFileSync: () => JSON.stringify([{ name: 'SyncOnly', path: 'C:\\App\\sync.exe', source: 'startmenu' }]),
      fileExists,
      realpath,
    });
    assert.equal(syncRes.length, 1);
    assert.strictEqual(syncRes[0].name, 'SyncOnly');
    const rAfterSync = await listInstalledAppsAsync({ platform: 'win32', execFile, fileExists, realpath, now });
    assert.equal(asyncCalls, 2);
    assert.strictEqual(rAfterSync[0].name, 'Alpha', '同步调用不得污染异步缓存');

    // 5. 超过 30s TTL 后重新查询
    clock += 25_000; // 距首次已 35s
    const rExpired = await listInstalledAppsAsync({ platform: 'win32', execFile, fileExists, realpath, now });
    assert.equal(asyncCalls, 3, '超过 30s TTL 应重新查询');
    assert.strictEqual(rExpired[0].name, 'Beta');
  } finally {
    clearWindowsAppsCache();
  }
});

test('B17 缓存失效与单飞竞态: clearWindowsAppsCache 使旧查询不回写且不误清新查询单飞句柄', async () => {
  const mod = await loadModule('server/computer-use/cu-apps.js');
  const listInstalledAppsAsync = requireExport(mod, 'listInstalledAppsAsync', 'server/computer-use/cu-apps.js');
  const clearWindowsAppsCache = requireExport(mod, 'clearWindowsAppsCache', 'server/computer-use/cu-apps.js');

  clearWindowsAppsCache();
  try {
    const d1 = makeDeferred();
    const d2 = makeDeferred();
    let callCount = 0;
    const execFile = () => {
      callCount += 1;
      if (callCount === 1) return d1.promise;
      if (callCount === 2) return d2.promise;
      throw new Error(`预期最多 2 次 execFile，实际第 ${callCount} 次`);
    };
    const common = { platform: 'win32', execFile, fileExists: () => true, realpath: (p) => p };

    // 第 1 次挂起
    const p1 = listInstalledAppsAsync(common);
    assert.equal(callCount, 1);

    // 清理缓存并立即并发发起第 2、3 次
    clearWindowsAppsCache();
    const p2 = listInstalledAppsAsync(common);
    const p3 = listInstalledAppsAsync(common);
    assert.equal(callCount, 2, '第 2、3 次应合并为 1 次新查询');

    // 第 1 次旧查询先 resolve
    d1.resolve({ stdout: JSON.stringify([{ name: 'StaleApp', path: 'C:\\App\\stale.exe', source: 'startmenu' }]), stderr: '' });
    const r1 = await p1;
    assert.strictEqual(r1[0]?.name, 'StaleApp');

    // 旧查询结束后，在 d2 未完成前再发起第 4 次：若旧查询未误清单飞句柄，应继续复用 d2（不触发第 3 次 execFile）
    const p4 = listInstalledAppsAsync(common);
    assert.equal(callCount, 2, '旧查询结束不得误清第 2/3 次共享的单飞句柄');

    // 新查询 resolve
    d2.resolve({ stdout: JSON.stringify([{ name: 'FreshApp', path: 'C:\\App\\fresh.exe', source: 'startmenu' }]), stderr: '' });
    const [r2, r3, r4] = await Promise.all([p2, p3, p4]);
    assert.strictEqual(r2[0]?.name, 'FreshApp');
    assert.strictEqual(r3[0]?.name, 'FreshApp');
    assert.strictEqual(r4[0]?.name, 'FreshApp');

    // 后续缓存读取应为 FreshApp 而非 StaleApp
    const cached = await listInstalledAppsAsync(common);
    assert.equal(callCount, 2);
    assert.strictEqual(cached[0]?.name, 'FreshApp');
  } finally {
    clearWindowsAppsCache();
  }
});

test('B18 负结果不缓存: 超时与非法 JSON 返回空且不写缓存，第 3 次恢复正常返回', async () => {
  const mod = await loadModule('server/computer-use/cu-apps.js');
  const listInstalledAppsAsync = requireExport(mod, 'listInstalledAppsAsync', 'server/computer-use/cu-apps.js');
  const clearWindowsAppsCache = requireExport(mod, 'clearWindowsAppsCache', 'server/computer-use/cu-apps.js');

  clearWindowsAppsCache();
  try {
    let calls = 0;
    const execFile = async () => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
      if (calls === 2) return { stdout: '{bad', stderr: '' };
      return { stdout: JSON.stringify([{ name: 'Recovered', path: 'C:\\App\\ok.exe', source: 'startmenu' }]), stderr: '' };
    };
    const common = { platform: 'win32', execFile, fileExists: () => true, realpath: (p) => p };

    assert.deepEqual(await listInstalledAppsAsync(common), []);
    assert.deepEqual(await listInstalledAppsAsync(common), []);
    const ok = await listInstalledAppsAsync(common);
    assert.equal(calls, 3, '超时与非法 JSON 均不得写入缓存，第 3 次必须真正触发 execFile');
    assert.equal(ok.length, 1);
    assert.strictEqual(ok[0].name, 'Recovered');

    // 第 4 次命中刚写入的有效缓存
    const hit = await listInstalledAppsAsync(common);
    assert.equal(calls, 3);
    assert.strictEqual(hit[0].name, 'Recovered');
  } finally {
    clearWindowsAppsCache();
  }
});

test('B22 二次校验失效与非法输入零 FS 访问: resolveWindowsAppInput 行为契约', async () => {
  const mod = await loadModule('server/computer-use/cu-apps.js');
  const resolveWindowsAppInput = requireExport(mod, 'resolveWindowsAppInput', 'server/computer-use/cu-apps.js');

  const installed = [
    { id: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', name: 'Google Chrome' },
  ];

  // 1. 名称唯一命中但二次存在性校验失败 → 返回空，不放行
  const staleRes = resolveWindowsAppInput('Google Chrome', installed, {
    fileExists: () => false,
    realpath: (p) => p,
  });
  assert.deepEqual(staleRes, { matches: [], byId: false });

  // 2. 非法形态不触发任何文件系统访问
  let fsCalls = 0;
  const spyExists = () => { fsCalls += 1; return true; };
  const spyRealpath = (p) => { fsCalls += 1; return p; };
  const badInputs = ['..', '.', '', '   ', 'Chrome\x00', 'Chrome\u200b', '\\\\server\\share\\a.exe', '/etc/passwd', 'C:\\App\\..\\evil.exe'];
  for (const inp of badInputs) {
    const out = resolveWindowsAppInput(inp, installed, { fileExists: spyExists, realpath: spyRealpath });
    assert.deepEqual(out, { matches: [], byId: false }, `非法输入 ${JSON.stringify(inp)} 应返回空`);
  }
  assert.equal(fsCalls, 0, '非法输入形态不得触发 fileExists/realpath');

  // 3. 正向：大小写不敏感按名命中且存在 → byId: false；按路径变体命中 → byId: true 且沿用友好名
  const byName = resolveWindowsAppInput('google chrome', installed, {
    fileExists: () => true,
    realpath: (p) => p,
  });
  assert.equal(byName.byId, false);
  assert.equal(byName.matches.length, 1);
  assert.strictEqual(byName.matches[0].name, 'Google Chrome');

  const byPath = resolveWindowsAppInput('c:/program files/google/chrome/application/chrome.exe', installed, {
    fileExists: () => true,
    realpath: () => 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  });
  assert.equal(byPath.byId, true);
  assert.equal(byPath.matches.length, 1);
  assert.strictEqual(byPath.matches[0].name, 'Google Chrome');
});
