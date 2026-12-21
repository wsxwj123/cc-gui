import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  importPublic,
  deferred,
  sleep,
  waitWriteIdle,
  withTempDir,
  withUnhandledRejectionGuard,
  makeEnoent,
  makeClaudeJson,
  makeFakeQuery,
} from './_helpers.mjs';

const nativeCatalogMod = await importPublic('server/services/native-catalog.js');
const { createNativeCatalog, CatalogError } = nativeCatalogMod;

function createBaseHarness(dir, overrides = {}) {
  const homeDir = path.join(dir, 'home');
  const wsDir = path.join(dir, 'ws');
  const neutral = path.join(dir, 'neutral');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(neutral, { recursive: true });
  const claudeJsonPath = path.join(homeDir, '.claude.json');
  const mcpJsonPath = path.join(wsDir, '.mcp.json');
  let queryCalls = 0;

  const catalog = createNativeCatalog({
    env: () => ({}),
    home: () => homeDir,
    neutralDir: () => neutral,
    resolveCli: () => '/usr/local/bin/claude',
    resolveWorkspace: async () => ({ ok: true, real: wsDir, lexical: wsDir }),
    isTrusted: async () => true,
    alive: () => false,
    killTree: () => true,
    closeGraceMs: 50,
    query: (args) => {
      queryCalls += 1;
      if (overrides._onQuery) return overrides._onQuery(args);
      return makeFakeQuery();
    },
    ...overrides,
  });

  return {
    catalog,
    homeDir,
    wsDir,
    claudeJsonPath,
    mcpJsonPath,
    get queryCalls() {
      return queryCalls;
    },
  };
}

test('N01: 单实例挂起与慢读合并——并发/连续取数及 toggle 轮询对同路径 readFile 严格仅调用 1 次', async () => {
  await withTempDir('r256-nc-n01-', async (dir) => {
    const hangGate = deferred();
    let claudeCalls = 0;
    const h = createBaseHarness(dir, {
      stateTimeoutMs: 50,
      readFile: async (file) => {
        if (file.endsWith('.claude.json')) {
          claudeCalls += 1;
          return await hangGate.promise;
        }
        if (file.endsWith('.mcp.json')) return '{}';
        throw makeEnoent(file);
      },
    });

    try {
      // 连续与并发调用 readWorkspaceMcpState（挂起超时）及 readStoredMcpConfig / allowEntryFor
      const pStored = h.catalog.readStoredMcpConfig(h.wsDir);
      const pAllow = h.catalog.allowEntryFor(h.wsDir, 'S');
      const [s1, s2] = await Promise.all([
        h.catalog.readWorkspaceMcpState({ cwd: h.wsDir }),
        h.catalog.readWorkspaceMcpState({ cwd: h.wsDir }),
      ]);
      const s3 = await h.catalog.readWorkspaceMcpState({ cwd: h.wsDir });

      for (const s of [s1, s2, s3]) {
        assert.equal(s.cwd, h.wsDir);
        assert.deepEqual(s.disabled, []);
        assert.deepEqual(s.error, {
          code: 'STORE_UNREADABLE',
          message: '读不出命令行配置,无法确认这个工作区的停用状态',
        });
      }
      assert.equal(h.queryCalls, 0, 'readWorkspaceMcpState 存档超时不得启动进程');
      assert.equal(claudeCalls, 1, `挂起期间对 .claude.json 的 readFile 必须严格为 1 次，实际为 ${claudeCalls}`);

      hangGate.resolve(makeClaudeJson({ wsKey: h.wsDir, disabled: [] }));
      const stored = await pStored;
      assert.ok(!stored.unreadable);
      const allow = await pAllow;
      assert.ok(allow && ('serverName' in allow || 'serverCommand' in allow));
    } finally {
      hangGate.resolve(makeClaudeJson({ wsKey: h.wsDir, disabled: [] }));
    }

    // 慢读轮询合并：单次 toggleMcpInWorkspace 回读阶段跨多轮 poll 只发起 1 次 readFile
    let phase = 'start';
    let slowReads = 0;
    const slowGate = deferred();
    const h2 = createBaseHarness(dir, {
      toggleTimeoutMs: 2000,
      togglePollMs: 20,
      toggleOkGraceMs: 500,
      readFile: async (file) => {
        if (file.endsWith('.claude.json')) {
          if (phase === 'start') {
            phase = 'poll';
            return makeClaudeJson({ wsKey: h2.wsDir, disabled: [] });
          }
          slowReads += 1;
          return await slowGate.promise;
        }
        if (file.endsWith('.mcp.json')) return '{}';
        throw makeEnoent(file);
      },
    });
    h2.catalog.setLiveQueryLookup({
      list: () => [{ sessionId: 's1', idle: true, query: makeFakeQuery(), markSynced() {} }],
      bumpMcpEpoch: () => 1,
    });

    try {
      const pToggle = h2.catalog.toggleMcpInWorkspace({
        cwd: h2.wsDir,
        name: 'S',
        enabled: false,
      });
      await sleep(130); // 跨越多个 20ms poll 周期
      assert.equal(slowReads, 1, `多轮 poll 期间慢读 .claude.json 应合并为 1 次，实际为 ${slowReads}`);
      slowGate.resolve(makeClaudeJson({ wsKey: h2.wsDir, disabled: ['S'] }));
      const res = await pToggle;
      assert.deepEqual(res, { ok: true, name: 'S', cwd: h2.wsDir, enabled: false });
      assert.equal(slowReads, 1);
    } finally {
      slowGate.resolve(makeClaudeJson({ wsKey: h2.wsDir, disabled: ['S'] }));
    }
  });
});

test('N02: 词法路径归并（POSIX 相对规范化与 win32 盘符大小写/斜杠等价）及跨文件互不阻塞', async () => {
  await withTempDir('r256-nc-n02-', async (dir) => {
    const wsReal = path.join(dir, 'w', 'b');
    fs.mkdirSync(wsReal, { recursive: true });
    fs.mkdirSync(path.join(dir, 'w', 'a'), { recursive: true });
    const lexA = `${path.join(dir, 'w')}/a/../b`;
    const lexB = `${path.join(dir, 'w')}/./b`;

    // A: POSIX 等价词法路径 <dir>/w/a/../b 与 <dir>/w/./b 合并为 1 次 .mcp.json 读取
    const mcpGatePosix = deferred();
    let posixMcpCalls = 0;
    let posixClaudeCalls = 0;
    const hPosix = createBaseHarness(dir, {
      platform: 'darwin',
      resolveWorkspace: async (raw) => {
        if (raw === lexA) return { ok: true, real: wsReal, lexical: lexA };
        if (raw === lexB) return { ok: true, real: wsReal, lexical: lexB };
        return { ok: true, real: wsReal, lexical: wsReal };
      },
      readFile: async (file) => {
        if (file.endsWith('.mcp.json')) {
          posixMcpCalls += 1;
          return await mcpGatePosix.promise;
        }
        if (file.endsWith('.claude.json')) {
          posixClaudeCalls += 1;
          return makeClaudeJson({ wsKey: wsReal, disabled: [] });
        }
        throw makeEnoent(file);
      },
    });

    try {
      const pA = hPosix.catalog.readWorkspaceMcpState({ cwd: lexA });
      const pB = hPosix.catalog.readWorkspaceMcpState({ cwd: lexB });
      await sleep(30);
      assert.equal(posixMcpCalls, 1, `POSIX 等价词法路径 .mcp.json 应合并为 1 次，实际为 ${posixMcpCalls}`);
      assert.ok(posixClaudeCalls >= 1, '未卡住的 .claude.json 必须正常执行不受 .mcp.json 挂起影响');

      mcpGatePosix.resolve('{"mcpServers":{}}');
      const [rA, rB] = await Promise.all([pA, pB]);
      assert.equal(rA.error, null);
      assert.equal(rB.error, null);
    } finally {
      mcpGatePosix.resolve('{"mcpServers":{}}');
    }

    // B: platform === 'win32' 下 C:/work 与 c:\work\. 合并为 1 次 .mcp.json 读取
    const mcpGateWin = deferred();
    let winMcpCalls = 0;
    const hWin = createBaseHarness(dir, {
      platform: 'win32',
      home: () => 'C:\\Users\\tester',
      readFile: async (file) => {
        if (file.toLowerCase().endsWith('.mcp.json')) {
          winMcpCalls += 1;
          return await mcpGateWin.promise;
        }
        if (file.toLowerCase().endsWith('.claude.json')) {
          return makeClaudeJson({ wsKey: 'C:\\work', disabled: [] });
        }
        throw makeEnoent(file);
      },
    });

    try {
      const pW1 = hWin.catalog.readStoredMcpConfig('C:/work');
      const pW2 = hWin.catalog.readStoredMcpConfig('c:\\work\\.');
      await sleep(30);
      assert.equal(winMcpCalls, 1, `win32 大小写/斜杠等价路径应合并为 1 次，实际为 ${winMcpCalls}`);
      mcpGateWin.resolve('{"mcpServers":{}}');
      const [rw1, rw2] = await Promise.all([pW1, pW2]);
      assert.ok(!rw1.unreadable);
      assert.ok(!rw2.unreadable);
    } finally {
      mcpGateWin.resolve('{"mcpServers":{}}');
    }
  });
});

test('N03: 不同 createNativeCatalog 实例在途完全隔离，且写入后回读无结果缓存', async () => {
  await withTempDir('r256-nc-n03-', async (dir) => {
    const gate1 = deferred();
    let disabledState = [];
    let c1Calls = 0;
    let c2Calls = 0;

    const h1 = createBaseHarness(dir, {
      readFile: async (file) => {
        if (file.endsWith('.claude.json')) {
          c1Calls += 1;
          return await gate1.promise;
        }
        if (file.endsWith('.mcp.json')) return '{}';
        throw makeEnoent(file);
      },
    });

    const h2 = createBaseHarness(dir, {
      readFile: async (file) => {
        if (file.endsWith('.claude.json')) {
          c2Calls += 1;
          return makeClaudeJson({ wsKey: h2.wsDir, disabled: disabledState });
        }
        if (file.endsWith('.mcp.json')) return '{}';
        throw makeEnoent(file);
      },
    });

    try {
      // 实例 1 挂起时，实例 2 独立完成
      const p1 = h1.catalog.readStoredMcpConfig(h1.wsDir);
      const r2First = await h2.catalog.readStoredMcpConfig(h2.wsDir);
      assert.ok(!r2First.unreadable);
      assert.equal(Array.from(r2First.disabled).includes('S'), false);
      assert.equal(c1Calls, 1);
      assert.equal(c2Calls, 1);

      // 无结果缓存：变更后紧随其后的读取立即看到新值
      disabledState = ['S'];
      const r2Second = await h2.catalog.readStoredMcpConfig(h2.wsDir);
      assert.ok(!r2Second.unreadable);
      assert.equal(Array.from(r2Second.disabled).includes('S'), true);
      assert.equal(c2Calls, 2);

      gate1.resolve(makeClaudeJson({ wsKey: h1.wsDir, disabled: [] }));
      const r1 = await p1;
      assert.ok(!r1.unreadable);
    } finally {
      gate1.resolve(makeClaudeJson({ wsKey: h1.wsDir, disabled: [] }));
    }
  });
});

test('N04: 挂起读取故障释放（reject/resolve）后恢复正常，持续挂起期间写锁始终归零', async () => {
  await withTempDir('r256-nc-n04-', async (dir) => {
    let claudeCalls = 0;
    let stage = 'hang1';
    const gate1 = deferred();
    const gate2 = deferred();
    let latestDisabled = ['S'];

    const h = createBaseHarness(dir, {
      stateTimeoutMs: 45,
      toggleTimeoutMs: 80,
      toggleRecheckMs: 40,
      togglePollMs: 15,
      readFile: async (file) => {
        if (file.endsWith('.claude.json')) {
          claudeCalls += 1;
          if (stage === 'hang1') return await gate1.promise;
          if (stage === 'ok1') return makeClaudeJson({ wsKey: h.wsDir, disabled: [] });
          if (stage === 'hang2') return await gate2.promise;
          return makeClaudeJson({ wsKey: h.wsDir, disabled: latestDisabled });
        }
        if (file.endsWith('.mcp.json')) return '{}';
        throw makeEnoent(file);
      },
    });

    try {
      // 阶段 1：第 1 次读取持续挂起，期间 state 与 toggle 复用同一次读取且写锁归零
      const st = await h.catalog.readWorkspaceMcpState({ cwd: h.wsDir });
      assert.equal(st.error?.code, 'STORE_UNREADABLE');
      assert.equal(claudeCalls, 1);

      await assert.rejects(
        () => h.catalog.toggleMcpInWorkspace({ cwd: h.wsDir, name: 'S', enabled: false }),
        (err) => err instanceof CatalogError && (err.status === 504 || err.status === 503),
      );
      assert.deepEqual(await waitWriteIdle(h.catalog), { running: 0, queued: 0 });
      assert.equal(claudeCalls, 1, `挂起未结束前应复用同一次读取，实际调用 ${claudeCalls} 次`);

      // 阶段 2：挂起读取 reject 释放后，后续读取必须重新发起并恢复正常
      stage = 'ok1';
      gate1.reject(Object.assign(new Error('disk timeout'), { code: 'ETIMEDOUT' }));
      await sleep(20);
      const recovered1 = await h.catalog.readStoredMcpConfig(h.wsDir);
      assert.ok(!recovered1.unreadable);
      assert.equal(Array.from(recovered1.disabled).includes('S'), false);
      assert.equal(claudeCalls, 2);

      // 阶段 3：再次挂起后 resolve 释放，随后更新内容必须重新读到最新值
      stage = 'hang2';
      const st2 = await h.catalog.readWorkspaceMcpState({ cwd: h.wsDir });
      assert.equal(st2.error?.code, 'STORE_UNREADABLE');
      assert.equal(claudeCalls, 3);
      stage = 'ok2';
      gate2.resolve(makeClaudeJson({ wsKey: h.wsDir, disabled: [] }));
      await sleep(20);

      latestDisabled = ['S'];
      const recovered2 = await h.catalog.readStoredMcpConfig(h.wsDir);
      assert.ok(!recovered2.unreadable);
      assert.equal(Array.from(recovered2.disabled).includes('S'), true);
      assert.equal(claudeCalls, 4);
    } finally {
      gate1.resolve(makeClaudeJson({ wsKey: h.wsDir, disabled: [] }));
      gate2.resolve(makeClaudeJson({ wsKey: h.wsDir, disabled: [] }));
    }
  });
});

test('N05: 注入 readFile 同步抛错按不可读处理且不残留在途表，后续正常读取立即恢复', async () => {
  await withTempDir('r256-nc-n05-', async (dir) => {
    let claudeCalls = 0;
    const h = createBaseHarness(dir, {
      readFile: (file) => {
        if (file.endsWith('.claude.json')) {
          claudeCalls += 1;
          if (claudeCalls === 1) {
            throw new Error('sync readFile explosion');
          }
          return Promise.resolve(makeClaudeJson({ wsKey: h.wsDir, disabled: ['S'] }));
        }
        if (file.endsWith('.mcp.json')) return Promise.resolve('{}');
        return Promise.reject(makeEnoent(file));
      },
    });

    const first = await h.catalog.readStoredMcpConfig(h.wsDir);
    assert.deepEqual(first, { unreadable: true });
    assert.equal(claudeCalls, 1);

    const second = await h.catalog.readStoredMcpConfig(h.wsDir);
    assert.ok(!second.unreadable);
    assert.equal(Array.from(second.disabled).includes('S'), true);
    assert.equal(claudeCalls, 2);
  });
});

test('N06: 注入 readFile 在超时之后异步 reject 不产生进程级 UnhandledPromiseRejection', async () => {
  await withTempDir('r256-nc-n06-', async (dir) => {
    const hangGate = deferred();
    const h = createBaseHarness(dir, {
      stateTimeoutMs: 40,
      toggleTimeoutMs: 60,
      toggleRecheckMs: 30,
      readFile: async (file) => {
        if (file.endsWith('.claude.json')) return await hangGate.promise;
        if (file.endsWith('.mcp.json')) return '{}';
        throw makeEnoent(file);
      },
    });

    const { errors } = await withUnhandledRejectionGuard(async () => {
      const st = await h.catalog.readWorkspaceMcpState({ cwd: h.wsDir });
      assert.equal(st.error?.code, 'STORE_UNREADABLE');

      await assert.rejects(
        () => h.catalog.toggleMcpInWorkspace({ cwd: h.wsDir, name: 'S', enabled: false }),
        (err) => err instanceof CatalogError,
      );
      assert.deepEqual(await waitWriteIdle(h.catalog), { running: 0, queued: 0 });

      // 在所有调用均已超时返回后再异步 reject
      await sleep(20);
      hangGate.reject(Object.assign(new Error('late EIO'), { code: 'EIO' }));
    });

    assert.equal(errors.length, 0, `超时后异步 reject 不得触发 UnhandledPromiseRejection，实际 ${errors.length} 次`);
  });
});
