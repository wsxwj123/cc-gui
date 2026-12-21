// r256-read-coalesce 专项白盒单测:
// 覆盖 Windows/POSIX 纯词法归一、read-capped.js 内部并发边界(参数校验先后、maxBytes=0、多档一步升限、
// 小上限插队脱离单发、retries>=2 显式截断、Buffer 共享隔离、晚到拒绝无 UnhandledPromiseRejection)
// 以及 native-catalog.js 实例级合并与虚拟时钟精确边界时间守卫。
// Run: node tests/unit/check-r256-read-coalesce.mjs
import assert from 'node:assert/strict';
import fs, { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'r256-unit-'));
const SAVED = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
const PROC_HOME = path.join(ROOT, 'proc-home');
fs.mkdirSync(PROC_HOME, { recursive: true });
process.env.HOME = PROC_HOME;
process.env.USERPROFILE = PROC_HOME;
delete process.env.CLAUDE_CONFIG_DIR;

const { readRegularFileCapped, readRegularFileCappedBuffer, normalizeReadKey } = await import('../../server/utils/read-capped.js');
const { createNativeCatalog, createCoalescedReader } = await import('../../server/services/native-catalog.js');

let pass = 0;
let fail = 0;
async function check(name, fn) {
  try { await fn(); pass += 1; console.log(`  ok  ${name}`); }
  catch (e) { fail += 1; console.log(`  FAIL ${name}\n       ${e?.stack?.split('\n').slice(0, 4).join('\n       ') || e}`); }
}

const put = (f, s) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); };
const errOf = (p) => p.then(() => null, (e) => e);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

/** 临时包裹 fs.promises.open,记录打开次数并可按需拦截单次 open;结束自动恢复。 */
async function withOpenSpy(interceptor, fn) {
  const orig = fsp.open;
  let calls = 0;
  fsp.open = async function openSpy(file, flags, mode) {
    calls += 1;
    const idx = calls;
    if (interceptor) {
      const custom = interceptor({ idx, file, flags, mode, orig: () => orig.call(this, file, flags, mode) });
      if (custom !== undefined) return custom;
    }
    return orig.call(this, file, flags, mode);
  };
  try {
    return await fn({ count: () => calls });
  } finally {
    fsp.open = orig;
  }
}

// ── 1. normalizeReadKey 纯词法归一(POSIX + Windows) ──
await check('W1 normalizeReadKey:跳过合并输入(非字符串、空串、含 NUL、Windows 扩展路径)返回 null', () => {
  const nulPath = `/tmp/a${String.fromCharCode(0)}b.json`;
  for (const bad of [null, undefined, 123, Buffer.from('/tmp/a'), new URL('file:///tmp/a'), '', nulPath]) {
    assert.equal(normalizeReadKey(bad, 'darwin'), null, `posix ${String(bad)}`);
    assert.equal(normalizeReadKey(bad, 'win32'), null, `win32 ${String(bad)}`);
  }
  assert.equal(normalizeReadKey('\\\\?\\C:\\work\\.mcp.json', 'win32'), null, 'win32 扩展长度路径跳过合并');
  assert.equal(normalizeReadKey('\\\\?\\a', 'darwin'), null, '扩展长度前缀统一跳过合并透传');
});

await check('W2 normalizeReadKey(POSIX):冗余路径归并、大小写敏感、根路径不双斜杠、目录语义与普通文件隔离', () => {
  assert.equal(normalizeReadKey('/a/b/../c.json', 'linux'), normalizeReadKey('/a/./c.json', 'linux'));
  assert.notEqual(normalizeReadKey('/a/File.json', 'darwin'), normalizeReadKey('/a/file.json', 'darwin'));
  assert.equal(normalizeReadKey('/', 'darwin'), '/');
  assert.equal(normalizeReadKey('///', 'darwin'), '/');
  assert.equal(normalizeReadKey('/a/..', 'darwin'), '/');
  assert.equal(normalizeReadKey('/a/b.json/', 'darwin'), '/a/b.json/');
  assert.equal(normalizeReadKey('/a/b.json/.', 'darwin'), '/a/b.json/');
  assert.equal(normalizeReadKey('/a/b.json/sub/..', 'darwin'), '/a/b.json/');
  assert.notEqual(normalizeReadKey('/a/b.json/', 'darwin'), normalizeReadKey('/a/b.json', 'darwin'));
  assert.equal(normalizeReadKey('/a/foo.', 'darwin'), '/a/foo.', '以点结尾的普通文件名不是目录语义');
  assert.equal(normalizeReadKey('/a/foo..', 'darwin'), '/a/foo..', '以双点结尾的普通文件名不是目录语义');
});

await check('W3 normalizeReadKey(Windows):分隔符与大小写归一、根路径与 UNC 根、目录语义含 C:. 与 C:..', () => {
  assert.equal(normalizeReadKey('C:/Dir/A.json', 'win32'), 'c:\\dir\\a.json');
  assert.equal(normalizeReadKey('c:\\dir\\.\\a.json', 'win32'), 'c:\\dir\\a.json');
  assert.equal(normalizeReadKey('C:/Dir/Sub/../A.json', 'win32'), 'c:\\dir\\a.json');
  assert.equal(normalizeReadKey('C:\\', 'win32'), 'c:\\');
  assert.equal(normalizeReadKey('C:/', 'win32'), 'c:\\');
  assert.equal(normalizeReadKey('C:/a/..', 'win32'), 'c:\\');
  assert.equal(normalizeReadKey('\\\\SRV\\Share\\', 'win32'), '\\\\srv\\share\\');
  assert.equal(normalizeReadKey('C:/a/b.json/', 'win32'), 'c:\\a\\b.json\\');
  assert.equal(normalizeReadKey('C:\\a\\b.json\\.', 'win32'), 'c:\\a\\b.json\\');
  assert.equal(normalizeReadKey('C:/a/b.json/x/..', 'win32'), 'c:\\a\\b.json\\');
  assert.notEqual(normalizeReadKey('C:/a/b.json/', 'win32'), normalizeReadKey('C:/a/b.json', 'win32'));
  assert.equal(normalizeReadKey('C:\\a\\foo.', 'win32'), 'c:\\a\\foo.', '以点结尾普通文件不补尾反斜杠');
  const dotDrive = normalizeReadKey('C:.', 'win32');
  const dotDotDrive = normalizeReadKey('C:..', 'win32');
  assert.equal(dotDrive.endsWith('\\'), true, `C:. 保留目录尾反斜杠: ${dotDrive}`);
  assert.equal(dotDotDrive.endsWith('\\'), true, `C:.. 保留目录尾反斜杠: ${dotDotDrive}`);
});

// ── 2. read-capped.js 内部并发边界 ──
await check('W4 参数校验先于跳过合并:空串与非字符串遇非法 maxBytes 均抛 TypeError;合法 maxBytes 透传并按 string/Buffer 返回', async () => {
  const f = path.join(ROOT, 'w4.txt');
  put(f, 'hello-w4');
  for (const badPath of ['', `/tmp/x${String.fromCharCode(0)}y`, pathToFileURL(f), Buffer.from(f)]) {
    await assert.rejects(() => readRegularFileCapped(badPath, -1), TypeError);
    await assert.rejects(() => readRegularFileCappedBuffer(badPath, -1), TypeError);
    await assert.rejects(() => readRegularFileCapped(badPath, 1.5), TypeError);
  }
  await assert.rejects(() => readRegularFileCapped('', 100), { code: 'ENOENT' });
  await assert.rejects(() => readRegularFileCappedBuffer('', 100), { code: 'ENOENT' });
  const textViaUrl = await readRegularFileCapped(pathToFileURL(f), 100);
  const bufViaBuf = await readRegularFileCappedBuffer(Buffer.from(f), 100);
  assert.equal(textViaUrl, 'hello-w4');
  assert.equal(Buffer.isBuffer(bufViaBuf), true);
  assert.equal(bufViaBuf.toString('utf-8'), 'hello-w4');
});

await check('W5 maxBytes=0 首次并发合并为 1 次 open,不误触发脱离单发;Buffer/string 混用零污染', async () => {
  const empty = path.join(ROOT, 'w5-empty.txt');
  const data = path.join(ROOT, 'w5-data.txt');
  put(empty, '');
  put(data, 'abcdef');

  const gate1 = deferred();
  await withOpenSpy(({ idx, orig }) => (idx === 1 ? gate1.promise.then(() => orig()) : undefined), async ({ count }) => {
    const p1 = readRegularFileCapped(empty, 0);
    const p2 = readRegularFileCappedBuffer(empty, 0);
    gate1.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1, '');
    assert.deepEqual(r2, Buffer.alloc(0));
    assert.equal(count(), 1, 'maxBytes=0 首次并发应合并为 1 次 open');
  });

  const gate2 = deferred();
  await withOpenSpy(({ idx, orig }) => (idx === 1 ? gate2.promise.then(() => orig()) : undefined), async ({ count }) => {
    const pBuf1 = readRegularFileCappedBuffer(data, 64);
    const pBuf2 = readRegularFileCappedBuffer(path.join(ROOT, '.', 'w5-data.txt'), 64);
    const pStr = readRegularFileCapped(data, 64);
    gate2.resolve();
    const b1 = await pBuf1;
    b1.fill(0x58); // 原地改脏
    const [b2, s] = await Promise.all([pBuf2, pStr]);
    assert.equal(b2.toString('utf-8'), 'abcdef');
    assert.equal(s, 'abcdef');
    assert.equal(count(), 1);
  });
});

await check('W6 多档升限(100/500/1000 读 800 字节):maxWanted 一步升限同步入表,底层严格 2 次 open', async () => {
  const f = path.join(ROOT, 'w6-800.txt');
  const payload = 'A'.repeat(800);
  put(f, payload);

  const gate = deferred();
  await withOpenSpy(({ idx, orig }) => (idx === 1 ? gate.promise.then(() => orig()) : undefined), async ({ count }) => {
    const p100 = errOf(readRegularFileCapped(f, 100));
    const p500 = errOf(readRegularFileCappedBuffer(f, 500));
    const p1000 = readRegularFileCapped(f, 1000);
    gate.resolve();
    const [e100, e500, s1000] = await Promise.all([p100, p500, p1000]);
    assert.equal(e100?.code, 'EFBIG');
    assert.equal(e500?.code, 'EFBIG');
    assert.equal(s1000, payload);
    assert.equal(count(), 2, '应一步升限到 1000,底层严格 2 次 open');
  });
});

await check('W7 升限重读同步占位入表:idx=2 启动瞬间插队小上限(50/20)复用大上限条目而不额外 open,且各自按 wantLimit 报 EFBIG', async () => {
  const f = path.join(ROOT, 'w7-800.txt');
  const payload = 'B'.repeat(800);
  put(f, payload);

  const gate1 = deferred();
  const gate2 = deferred();
  const extraSmalls = [];
  await withOpenSpy(({ idx, orig }) => {
    if (idx === 1) return gate1.promise.then(() => orig());
    if (idx === 2) {
      // 模拟 open 同步重入:此时 entry2(900) 必须已在 inflightReads 中占位
      extraSmalls.push(errOf(readRegularFileCapped(f, 50)), errOf(readRegularFileCappedBuffer(f, 20)));
      return gate2.promise.then(() => orig());
    }
    return undefined;
  }, async ({ count }) => {
    const pSmall = errOf(readRegularFileCapped(f, 100));
    const pBigStr = readRegularFileCapped(f, 900);
    const pBigBuf = readRegularFileCappedBuffer(f, 900);
    gate1.resolve();
    assert.equal((await pSmall)?.code, 'EFBIG');
    await sleep(10);
    gate2.resolve();
    const [rStr, rBuf, ...eExtras] = await Promise.all([pBigStr, pBigBuf, ...extraSmalls]);
    assert.equal(rStr, payload);
    assert.equal(Buffer.isBuffer(rBuf), true);
    assert.equal(rBuf.toString('utf-8'), payload);
    assert.equal(eExtras.length, 2);
    for (const err of eExtras) assert.equal(err?.code, 'EFBIG');
    assert.equal(count(), 2, '同步占位入表后插队小上限应复用 entry2,总 open 严格为 2 次');
  });
});

await check('W8 大上限在途 + 小上限(含 UTF-8 多字节)事后检查 EFBIG,且完成后不缓存', async () => {
  const f = path.join(ROOT, 'w8-utf8.txt');
  // 4 个中文字符 = 12 字节 UTF-8
  put(f, '中文测试');

  const gate = deferred();
  await withOpenSpy(({ idx, orig }) => (idx === 1 ? gate.promise.then(() => orig()) : undefined), async ({ count }) => {
    const pBig = readRegularFileCapped(f, 100);
    const pExact = readRegularFileCapped(f, 12);
    const pTooSmall = errOf(readRegularFileCapped(f, 11));
    const pZero = errOf(readRegularFileCappedBuffer(f, 0));
    gate.resolve();
    const [rBig, rExact, eSmall, eZero] = await Promise.all([pBig, pExact, pTooSmall, pZero]);
    assert.equal(rBig, '中文测试');
    assert.equal(rExact, '中文测试');
    assert.equal(eSmall?.code, 'EFBIG');
    assert.equal(eZero?.code, 'EFBIG');
    assert.equal(count(), 1);
  });

  // 修改文件后立即读到新内容(绝不缓存)
  put(f, '新内容');
  assert.equal(await readRegularFileCapped(f, 100), '新内容');
});

await check('W9 晚到异步拒绝不产生进程级 UnhandledPromiseRejection', async () => {
  const f = path.join(ROOT, 'w9.txt');
  put(f, '{}');
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const gate = deferred();
    await withOpenSpy(({ idx }) => (idx === 1 ? gate.promise : undefined), async () => {
      // 模拟调用方只等待超时然后放弃(外层捕获或丢弃)
      const p = readRegularFileCapped(f, 1024);
      const timedOut = await Promise.race([p, sleep(15).then(() => 'TIMEOUT')]);
      assert.equal(timedOut, 'TIMEOUT');
      p.catch(() => {}); // 调用方侧清理
      gate.reject(Object.assign(new Error('EIO late'), { code: 'EIO' }));
      await sleep(20);
    });
    assert.equal(unhandled.length, 0);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

// ── 3. native-catalog.js 实例级合并与虚拟时钟精确时间守卫 ──
function makeCatalogFixture(tag, { clockStart = 10000, extra = {} } = {}) {
  const home = path.join(ROOT, `nc-${tag}`);
  const ws = path.join(home, 'ws');
  const neutral = path.join(home, 'neutral');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(neutral, { recursive: true });
  const claudeFile = path.join(home, '.claude.json');
  const mcpFile = path.join(ws, '.mcp.json');
  put(claudeFile, JSON.stringify({ mcpServers: { S: { type: 'stdio', command: '/opt/s', args: [] } }, projects: { [ws]: { disabledMcpServers: [] } } }));
  put(mcpFile, '{}');
  let nowVal = clockStart;
  const queryCalls = [];
  const cat = createNativeCatalog({
    isTrusted: async () => true,
    resolveCli: () => '/fake/claude',
    resolveWorkspace: async (p) => ({ ok: true, real: path.resolve(p), lexical: path.resolve(p) }),
    env: () => ({}),
    home: () => home,
    neutralDir: () => neutral,
    platform: 'darwin',
    now: () => nowVal,
    killTree: () => true,
    alive: () => false,
    closeGraceMs: 20,
    toggleTimeoutMs: 1000,
    togglePollMs: 10,
    toggleOkGraceMs: 50,
    toggleErrGraceMs: 50,
    toggleRecheckMs: 200,
    query: (opts) => {
      queryCalls.push(opts);
      let endIter;
      const iterEnd = new Promise((r) => { endIter = r; });
      return {
        initializationResult: () => Promise.resolve({}),
        toggleMcpServer: () => new Promise(() => {}),
        mcpServerStatus: async () => [],
        close: () => endIter(),
        async* [Symbol.asyncIterator]() { await iterEnd; },
      };
    },
    ...extra,
  });
  return { home, ws, claudeFile, mcpFile, cat, queryCalls, advance: (ms) => { nowVal += ms; }, setNow: (v) => { nowVal = v; } };
}

await check('W10 native-catalog:readFile 同步抛错不入表,后续读取正常恢复', async () => {
  let calls = 0;
  const f = makeCatalogFixture('w10', {
    extra: {
      readFile: (file) => {
        if (file.endsWith('.claude.json')) {
          calls += 1;
          if (calls === 1) throw Object.assign(new Error('sync boom'), { code: 'EACCES' });
        }
        return fsp.readFile(file, 'utf-8');
      },
    },
  });
  assert.deepEqual(await f.cat.readStoredMcpConfig(f.ws), { unreadable: true });
  const ok = await f.cat.readStoredMcpConfig(f.ws);
  assert.equal(ok.unreadable, undefined);
  assert.deepEqual(ok.disabled, []);
  assert.equal(calls, 2);
});

await check('W11 native-catalog:开头读存档返回非目标状态但虚拟时钟已达 deadline → 504 CLI_TIMEOUT,不调会话且零中和进程', async () => {
  let sessionToggleCalls = 0;
  let adv;
  const f = makeCatalogFixture('w11', {
    extra: {
      readFile: async (file) => {
        if (file.endsWith('.claude.json')) adv(1500); // 开头读存档耗时超过 toggleTimeoutMs(1000),但仍在 readBudget 内返回
        return fsp.readFile(file, 'utf-8');
      },
    },
  });
  adv = f.advance;
  f.cat.setLiveQueryLookup({
    list: () => [{
      sessionId: 's1',
      idle: true,
      query: { toggleMcpServer: async () => { sessionToggleCalls += 1; }, mcpServerStatus: async () => [] },
    }],
    bumpMcpEpoch: () => 1,
  });
  const e = await errOf(f.cat.toggleMcpInWorkspace({ cwd: f.ws, name: 'S', enabled: false }));
  assert.deepEqual([e?.status, e?.code, e?.message], [504, 'CLI_TIMEOUT', '操作超时(1 秒);状态以重新读取为准']);
  assert.equal(sessionToggleCalls, 0);
  assert.equal(f.queryCalls.length, 0);
});

await check('W12 native-catalog:toggleViaNeutral 在 probeSettings() 越过 deadline 时不调用 launch,直接 504 CLI_TIMEOUT', async () => {
  let adv;
  const f = makeCatalogFixture('w12', {
    extra: {
      readFile: async (file) => {
        if (file.endsWith('settings.json')) adv(1200); // probeSettings 越过 deadline
        return fsp.readFile(file, 'utf-8');
      },
    },
  });
  adv = f.advance;
  f.cat.setLiveQueryLookup({ list: () => [], bumpMcpEpoch: () => 1 });
  const e = await errOf(f.cat.toggleMcpInWorkspace({ cwd: f.ws, name: 'S', enabled: false }));
  assert.deepEqual([e?.status, e?.code, e?.message], [504, 'CLI_TIMEOUT', '操作超时(1 秒);状态以重新读取为准']);
  assert.equal(f.queryCalls.length, 0, 'probeSettings 超时后不得调用 launch');
});

await check('W13 native-catalog:插件服务器会话中途退出且 gone() 回读越过 deadline → 504 CLI_TIMEOUT(非 409 NEEDS_SESSION)', async () => {
  let adv;
  let sessions = [];
  let claudeReads = 0;
  const f = makeCatalogFixture('w13', {
    extra: {
      readFile: async (file) => {
        if (file.endsWith('.claude.json')) {
          claudeReads += 1;
          if (claudeReads === 2) {
            // 首次轮询返回未变后、gone() 触发前只前进 100ms(未超 deadline=11000)
            adv(100);
            sessions = []; // 会话中途退出
          } else if (claudeReads === 3) {
            // gone() 内 readBudget 回读越过 deadline
            adv(1200);
          }
        }
        return fsp.readFile(file, 'utf-8');
      },
    },
  });
  adv = f.advance;
  sessions = [{
    sessionId: 'sp',
    idle: true,
    query: { toggleMcpServer: () => new Promise(() => {}), mcpServerStatus: async () => [] },
  }];
  f.cat.setLiveQueryLookup({ list: () => sessions, bumpMcpEpoch: () => 1 });
  const e = await errOf(f.cat.toggleMcpInWorkspace({ cwd: f.ws, name: 'plugin:demo:srv', enabled: false }));
  assert.deepEqual([e?.status, e?.code, e?.message], [504, 'CLI_TIMEOUT', '操作超时(1 秒);状态以重新读取为准']);
  assert.equal(f.queryCalls.length, 0);
});

await check('W14 native-catalog:toggleViaNeutral 握手完成瞬间越过 deadline → 跳过 attemptToggle 但仍关进程并回读成功', async () => {
  let adv;
  let neutralToggleCalls = 0;
  let closed = false;
  const f = makeCatalogFixture('w14', {
    extra: {
      query: ({ options }) => {
        let endIter;
        const iterEnd = new Promise((r) => { endIter = r; });
        return {
          initializationResult: async () => {
            adv(1200); // 握手完成瞬间越过 deadline
            return {};
          },
          toggleMcpServer: () => { neutralToggleCalls += 1; return Promise.resolve(); },
          mcpServerStatus: async () => [],
          close: () => {
            closed = true;
            // 模拟关闭前已完成落盘
            put(f.claudeFile, JSON.stringify({ mcpServers: { S: { type: 'stdio', command: '/opt/s', args: [] } }, projects: { [options.cwd]: { disabledMcpServers: ['S'] } } }));
            endIter();
          },
          async* [Symbol.asyncIterator]() { await iterEnd; },
        };
      },
    },
  });
  adv = f.advance;
  f.cat.setLiveQueryLookup({ list: () => [], bumpMcpEpoch: () => 1 });
  const res = await f.cat.toggleMcpInWorkspace({ cwd: f.ws, name: 'S', enabled: false });
  assert.deepEqual(res, { ok: true, name: 'S', cwd: f.ws, enabled: false });
  assert.equal(closed, true, '必须关闭中和进程');
  assert.equal(neutralToggleCalls, 0, '握手后已越过 deadline 应跳过 attemptToggle');
});

await check('W15 重要1:settings.json 挂起时 toggleMcpInWorkspace 在时限内返 504 CLI_TIMEOUT 且全局写锁释放,恢复后后续请求成功', async () => {
  let hangSettings = true;
  let settingsCalls = 0;
  const pendingSettings = [];
  const f = makeCatalogFixture('w15', {
    extra: {
      now: Date.now,
      toggleTimeoutMs: 180,
      toggleRecheckMs: 60,
      readFile: (file) => {
        if (file.endsWith('settings.json') && hangSettings) {
          settingsCalls += 1;
          return new Promise((_, reject) => { pendingSettings.push(reject); });
        }
        return fsp.readFile(file, 'utf-8');
      },
      query: ({ options }) => {
        let endIter;
        const iterEnd = new Promise((r) => { endIter = r; });
        return {
          initializationResult: async () => ({}),
          toggleMcpServer: async (name, enabled) => {
            put(f.claudeFile, JSON.stringify({ mcpServers: { S: { type: 'stdio', command: '/opt/s', args: [] } }, projects: { [options.cwd]: { disabledMcpServers: enabled ? [] : [name] } } }));
          },
          mcpServerStatus: async () => [],
          close: () => endIter(),
          async* [Symbol.asyncIterator]() { await iterEnd; },
        };
      },
    },
  });
  f.cat.setLiveQueryLookup({ list: () => [], bumpMcpEpoch: () => 1 });
  const t0 = Date.now();
  const e1 = await errOf(f.cat.toggleMcpInWorkspace({ cwd: f.ws, name: 'S', enabled: false }));
  assert.deepEqual([e1?.status, e1?.code, e1?.message], [504, 'CLI_TIMEOUT', '操作超时(0 秒);状态以重新读取为准']);
  assert.ok(Date.now() - t0 < 1000, '应在总时限内及时返回 504,不永久阻塞');
  assert.equal(f.queryCalls.length, 0, 'settings.json 挂起超时不得启动中和进程');
  await sleep(20);
  assert.deepEqual(f.cat._stats().write, { running: 0, queued: 0 }, '全局 writeLimiter 写锁必须释放归零');

  // 挂起未释放时再次尝试仍合并复用 1 次底层 settings.json 读取,且写锁同样归零
  const e2 = await errOf(f.cat.toggleMcpInWorkspace({ cwd: f.ws, name: 'S', enabled: false }));
  assert.equal(e2?.code, 'CLI_TIMEOUT');
  assert.equal(settingsCalls, 1, '挂起期间连续请求应复用 1 次 settings.json 读取');
  await sleep(20);
  assert.deepEqual(f.cat._stats().write, { running: 0, queued: 0 });

  // 释放旧挂起并恢复正常后,后续 toggle 正常完成
  hangSettings = false;
  for (const reject of pendingSettings.splice(0)) reject(Object.assign(new Error('EIO settings'), { code: 'EIO' }));
  const ok = await f.cat.toggleMcpInWorkspace({ cwd: f.ws, name: 'S', enabled: false });
  assert.deepEqual(ok, { ok: true, name: 'S', cwd: f.ws, enabled: false });
  for (let i = 0; i < 20 && f.cat._stats().write.running > 0; i += 1) await sleep(20);
  assert.deepEqual(f.cat._stats().write, { running: 0, queued: 0 });

  // 默认 readFile 走 1 MiB 限量读:settings.json 超限时安全回退 cleanupPeriodDays=36500 而不 OOM
  const bigHome = path.join(ROOT, 'w15-big-settings');
  const bigWs = path.join(bigHome, 'ws');
  const bigNeutral = path.join(bigHome, 'neutral');
  fs.mkdirSync(bigWs, { recursive: true });
  fs.mkdirSync(bigNeutral, { recursive: true });
  put(path.join(bigHome, '.claude', 'settings.json'), `{"cleanupPeriodDays":7,"pad":"${'x'.repeat(1024 * 1024 + 32)}"}`);
  let seenCleanup = null;
  const bigCat = createNativeCatalog({
    isTrusted: async () => true,
    resolveCli: () => '/fake/claude',
    resolveWorkspace: async (p) => ({ ok: true, real: path.resolve(p), lexical: path.resolve(p) }),
    env: () => ({}),
    home: () => bigHome,
    neutralDir: () => bigNeutral,
    platform: 'darwin',
    killTree: () => true,
    alive: () => false,
    closeGraceMs: 20,
    query: ({ options }) => {
      seenCleanup = options.settings?.cleanupPeriodDays;
      let endIter;
      const iterEnd = new Promise((r) => { endIter = r; });
      return {
        initializationResult: async () => ({ commands: [], agents: [] }),
        mcpServerStatus: async () => [],
        close: () => endIter(),
        async* [Symbol.asyncIterator]() { await iterEnd; },
      };
    },
  });
  await bigCat.readCommands({ cwd: bigWs });
  assert.equal(seenCleanup, 36500, '超大 settings.json 应触发 EFBIG 并安全回退 cleanupPeriodDays=36500');
});

await check('W16 重要3:Finite(100) + Finite(500) + 多个 undefined 并发升级到达 retries>=2 时按复合兜底键合并,无集体穿透', async () => {
  const payload = 'Z'.repeat(800);
  const gates = [deferred(), deferred(), deferred()];
  const seenLimits = [];
  const reader = createCoalescedReader(async (_file, maxBytes) => {
    const idx = seenLimits.length;
    seenLimits.push(maxBytes);
    if (gates[idx]) await gates[idx].promise;
    if (maxBytes !== undefined && Buffer.byteLength(payload, 'utf8') > maxBytes) {
      throw Object.assign(new Error('文件超过读取上限'), { code: 'EFBIG' });
    }
    return payload;
  }, () => 'darwin');

  const file = path.join(ROOT, 'w16-coalesce.json');
  const p100 = errOf(reader(file, 100));
  const p500 = errOf(reader(file, 500));
  const pInfList = Array.from({ length: 6 }, () => reader(file, undefined));

  // 第 1 轮(100)失败 -> 500 同步建第 2 轮,6 个 undefined 复用 500 -> 第 2 轮(500)失败 -> 6 个 undefined 进入 retries>=2 兜底键
  gates[0].resolve();
  assert.equal((await p100)?.code, 'EFBIG');
  await sleep(5);
  gates[1].resolve();
  assert.equal((await p500)?.code, 'EFBIG');
  await sleep(5);
  gates[2].resolve();
  const infResults = await Promise.all(pInfList);
  for (const r of infResults) assert.equal(r, payload);
  assert.deepEqual(seenLimits, [100, 500, undefined], `6 个并发 undefined 在兜底路径必须合并为 1 次,实际调用: ${JSON.stringify(seenLimits)}`);
});

await check('W17 重要2:Win32 扩展/设备前缀(含正反混合斜杠)跳过词法折叠并返回精确隔离字面键去重,\\\\?\\ 保持透传', () => {
  const prefixCases = [
    ['//?/C:/work/../a.json', '//?/C:/a.json'],
    ['\\\\.\\pipe\\mcp-sock', '\\\\.\\pipe\\MCP-SOCK'],
    ['//./NUL', '//./nul'],
    ['\\\\?/C:/work/../a.json', '\\\\?/C:/a.json'],
    ['//?\\C:\\work\\..\\a.json', '//?\\C:\\a.json'],
    ['/\\./pipe/mcp', '/\\./pipe/MCP'],
    ['\\/./pipe/mcp', '\\/./pipe/MCP'],
    ['/\\?\\C:\\work\\..\\a.json', '/\\?\\C:\\a.json'],
    ['\\/?\\C:\\work\\..\\a.json', '\\/?\\C:\\a.json'],
  ];
  for (const [a, b] of prefixCases) {
    const ka = normalizeReadKey(a, 'win32');
    const kb = normalizeReadKey(b, 'win32');
    assert.equal(ka, `\0raw:${a}`, `精确字面键保留原串不词法折叠: ${a}`);
    assert.equal(normalizeReadKey(a, 'win32'), ka, '相同字面路径合并到同一键');
    assert.notEqual(ka, kb, `不同字面路径不得错误折叠或大小写合并: ${a} vs ${b}`);
  }
  assert.equal(normalizeReadKey('\\\\?\\C:\\work\\a.json', 'win32'), null, '\\\\?\\ 维持透传不破坏 R07');
});

await check('W18 建议1:createCoalescedReader 拒绝 NaN 与非法 maxBytes(抛 TypeError),绝不静默退化为不限量也不污染合法在途读取', async () => {
  const gate = deferred();
  let calls = 0;
  const reader = createCoalescedReader(async () => {
    calls += 1;
    await gate.promise;
    return '{"ok":true}';
  }, () => 'darwin');

  const file = path.join(ROOT, 'w18-args.json');
  const pGood = reader(file, 1024);
  for (const bad of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY, '10', null]) {
    await assert.rejects(() => reader(file, bad), TypeError, `非法 maxBytes 必须抛 TypeError: ${String(bad)}`);
  }
  assert.equal(calls, 1, '非法 maxBytes 不得触发底层读取');
  gate.resolve();
  assert.equal(await pGood, '{"ok":true}');
});

for (const [k, v] of Object.entries(SAVED)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
fs.rmSync(ROOT, { recursive: true, force: true });
console.log(`check-r256-read-coalesce: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
