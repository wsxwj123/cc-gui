import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  importPublic,
  deferred,
  sleep,
  captureOutcome,
  waitWriteIdle,
  withTempDir,
  makeEnoent,
  makeClaudeJson,
  makeFakeQuery,
} from './_helpers.mjs';

const nativeCatalogMod = await importPublic('server/services/native-catalog.js');
const { createNativeCatalog, CatalogError } = nativeCatalogMod;

function assertTimeout504(err, expectedSeconds) {
  assert.ok(err instanceof CatalogError, `期望 CatalogError，实际为 ${err?.constructor?.name}: ${err?.message}`);
  assert.equal(err.status, 504);
  assert.equal(err.code, 'CLI_TIMEOUT');
  assert.equal(err.message, `操作超时(${expectedSeconds} 秒);状态以重新读取为准`);
}

function makeHarness(dir, overrides = {}) {
  const homeDir = path.join(dir, 'home');
  const wsDir = path.join(dir, 'ws');
  const neutral = path.join(dir, 'neutral');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(neutral, { recursive: true });
  let queryCalls = 0;
  let lastQueryOptions = null;
  let bumpCalls = 0;
  let liveSessions = [];

  const catalog = createNativeCatalog({
    env: () => ({}),
    home: () => homeDir,
    neutralDir: () => neutral,
    resolveCli: () => '/usr/local/bin/claude',
    resolveWorkspace: async () => ({ ok: true, real: wsDir, lexical: wsDir }),
    isTrusted: async () => true,
    alive: () => false,
    killTree: () => true,
    closeGraceMs: 40,
    query: (args) => {
      queryCalls += 1;
      lastQueryOptions = args?.options ?? null;
      if (overrides._onQuery) return overrides._onQuery(args);
      return makeFakeQuery();
    },
    ...overrides,
  });

  catalog.setLiveQueryLookup({
    list: () => liveSessions,
    bumpMcpEpoch: () => {
      bumpCalls += 1;
      return bumpCalls;
    },
  });

  return {
    catalog,
    wsDir,
    setLive(arr) {
      liveSessions = arr;
    },
    get queryCalls() {
      return queryCalls;
    },
    get lastQueryOptions() {
      return lastQueryOptions;
    },
    get bumpCalls() {
      return bumpCalls;
    },
  };
}

test('T01: 会话已回应成功但回读卡住至总时限耗尽——普通与插件均报 504 CLI_TIMEOUT（验证 <N> 取整、0 次中和进程、不关会话、写锁归零）', async () => {
  await withTempDir('r256-tg-t01-', async (dir) => {
    const cases = [
      { name: 'S', timeoutMs: 400, expectedSec: 0 },
      { name: 'plugin:demo:srv', timeoutMs: 600, expectedSec: 1 },
    ];

    for (const c of cases) {
      let claudeReads = 0;
      const hangRead = deferred();
      const h = makeHarness(dir, {
        toggleTimeoutMs: c.timeoutMs,
        togglePollMs: 25,
        toggleOkGraceMs: 120,
        toggleRecheckMs: 100,
        readFile: async (file) => {
          if (file.endsWith('.claude.json')) {
            claudeReads += 1;
            if (claudeReads === 1) {
              return makeClaudeJson({ wsKey: h.wsDir, disabled: [] });
            }
            return await hangRead.promise;
          }
          if (file.endsWith('.mcp.json')) return '{}';
          throw makeEnoent(file);
        },
      });

      const sessionQuery = makeFakeQuery({
        onToggle: async () => {},
      });
      h.setLive([{ sessionId: 's1', idle: true, query: sessionQuery, markSynced() {} }]);

      try {
        await assert.rejects(
          () => h.catalog.toggleMcpInWorkspace({ cwd: h.wsDir, name: c.name, enabled: false }),
          (err) => {
            assertTimeout504(err, c.expectedSec);
            return true;
          },
        );
        assert.equal(h.queryCalls, 0, `${c.name}: 回读超时绝不得启动中和进程`);
        assert.equal(h.bumpCalls, 0, `${c.name}: 超时不得递增 MCP 代数`);
        assert.equal(sessionQuery.closed, false, `${c.name}: 会话路径超时不得关闭用户会话`);
        assert.equal(claudeReads, 2, `${c.name}: 开头 1 次 + 回读复用 1 次应共 2 次，实际 ${claudeReads}`);
        assert.deepEqual(await waitWriteIdle(h.catalog), { running: 0, queued: 0 });
      } finally {
        hangRead.resolve(makeClaudeJson({ wsKey: h.wsDir, disabled: [] }));
      }
    }
  });
});

test('T02: 会话已回应报错（Server not found 与一般错误）但回读卡住至总时限耗尽——均报 504 CLI_TIMEOUT 且 0 次中和进程', async () => {
  await withTempDir('r256-tg-t02-', async (dir) => {
    const cases = [
      { name: 'S', errMsg: 'Server not found: S' },
      { name: 'plugin:demo:srv', errMsg: 'transport broken' },
    ];

    for (const c of cases) {
      let claudeReads = 0;
      const hangRead = deferred();
      const h = makeHarness(dir, {
        toggleTimeoutMs: 260,
        toggleErrGraceMs: 80,
        togglePollMs: 20,
        toggleRecheckMs: 80,
        readFile: async (file) => {
          if (file.endsWith('.claude.json')) {
            claudeReads += 1;
            if (claudeReads === 1) return makeClaudeJson({ wsKey: h.wsDir, disabled: [] });
            return await hangRead.promise;
          }
          if (file.endsWith('.mcp.json')) return '{}';
          throw makeEnoent(file);
        },
      });

      const sessionQuery = makeFakeQuery({
        onToggle: async () => {
          throw new Error(c.errMsg);
        },
      });
      h.setLive([{ sessionId: 's1', idle: true, query: sessionQuery, markSynced() {} }]);

      try {
        await assert.rejects(
          () => h.catalog.toggleMcpInWorkspace({ cwd: h.wsDir, name: c.name, enabled: false }),
          (err) => {
            assertTimeout504(err, 0);
            return true;
          },
        );
        assert.equal(h.queryCalls, 0, `${c.name}: 回读卡住耗尽总时限不得切中和进程`);
        assert.equal(h.bumpCalls, 0);
        assert.deepEqual(await waitWriteIdle(h.catalog), { running: 0, queued: 0 });
      } finally {
        hangRead.resolve(makeClaudeJson({ wsKey: h.wsDir, disabled: [] }));
      }
    }
  });
});

test('T03: 会话回读卡住期间会话中途退出（含退出复核回读越过总时限）——普通与插件均报 504 CLI_TIMEOUT 且 0 次中和进程', async () => {
  await withTempDir('r256-tg-t03-', async (dir) => {
    // 子场景 A：普通服务器，回读一直卡住期间会话中途退出
    {
      let claudeReads = 0;
      const hangRead = deferred();
      const toggleGate = deferred();
      const h = makeHarness(dir, {
        toggleTimeoutMs: 220,
        togglePollMs: 20,
        toggleRecheckMs: 80,
        readFile: async (file) => {
          if (file.endsWith('.claude.json')) {
            claudeReads += 1;
            if (claudeReads === 1) return makeClaudeJson({ wsKey: h.wsDir, disabled: [] });
            return await hangRead.promise;
          }
          if (file.endsWith('.mcp.json')) return '{}';
          throw makeEnoent(file);
        },
      });
      const sessionQuery = makeFakeQuery({
        onToggle: async () => await toggleGate.promise,
      });
      h.setLive([{ sessionId: 's1', idle: true, query: sessionQuery, markSynced() {} }]);

      try {
        const outcomeP = captureOutcome(
          h.catalog.toggleMcpInWorkspace({ cwd: h.wsDir, name: 'S', enabled: false }),
        );
        await sleep(60);
        h.setLive([]); // 触发会话中途退出

        const out = await outcomeP;
        assert.equal(out.ok, false, '预期抛出 504 CLI_TIMEOUT');
        assertTimeout504(out.error, 0);
        assert.equal(h.queryCalls, 0, '会话退出且复核回读超时不得起中和进程');
        assert.equal(claudeReads, 2, `退出复核与最终回读必须复用在途读取，总计 2 次，实际 ${claudeReads}`);
        assert.deepEqual(await waitWriteIdle(h.catalog), { running: 0, queued: 0 });
      } finally {
        toggleGate.resolve();
        hangRead.resolve(makeClaudeJson({ wsKey: h.wsDir, disabled: [] }));
      }
    }

    // 子场景 B：插件服务器，会话临近总时限退出，退出复核回读在总时限后才返回未变 -> 必须报 504 而非 409 NEEDS_SESSION
    {
      let claudeReads = 0;
      const toggleGate = deferred();
      const h = makeHarness(dir, {
        toggleTimeoutMs: 180,
        togglePollMs: 20,
        toggleRecheckMs: 400,
        readFile: async (file) => {
          if (file.endsWith('.claude.json')) {
            claudeReads += 1;
            if (claudeReads === 1) return makeClaudeJson({ wsKey: h.wsDir, disabled: [] });
            await sleep(240); // 越过 180ms 总时限，但在 400ms toggleRecheckMs 预算内返回未变
            return makeClaudeJson({ wsKey: h.wsDir, disabled: [] });
          }
          if (file.endsWith('.mcp.json')) return '{}';
          throw makeEnoent(file);
        },
      });
      const sessionQuery = makeFakeQuery({
        onToggle: async () => await toggleGate.promise,
      });
      h.setLive([{ sessionId: 's1', idle: true, query: sessionQuery, markSynced() {} }]);

      try {
        const outcomeP = captureOutcome(
          h.catalog.toggleMcpInWorkspace({
            cwd: h.wsDir,
            name: 'plugin:demo:srv',
            enabled: false,
          }),
        );
        await sleep(60);
        h.setLive([]); // 会话中途退出

        const out = await outcomeP;
        assert.equal(out.ok, false, '预期抛出 504 CLI_TIMEOUT');
        assertTimeout504(out.error, 0);
        assert.equal(h.queryCalls, 0);
        assert.deepEqual(await waitWriteIdle(h.catalog), { running: 0, queued: 0 });
      } finally {
        toggleGate.resolve();
      }
    }
  });
});

test('T04: 普通服务器进入中和进程前总时限已耗尽（Server not found / 中途退出 / 回应成功未变）——绝不启动中和进程', async () => {
  await withTempDir('r256-tg-t04-', async (dir) => {
    const fastRead = async (wsDir, file) => {
      if (file.endsWith('.claude.json')) return makeClaudeJson({ wsKey: wsDir, disabled: [] });
      if (file.endsWith('.mcp.json')) return '{}';
      throw makeEnoent(file);
    };

    // 分支 A：会话在临近总时限时返回 Server not found，经过错误宽限期后进入中和进程前总时限已耗尽
    {
      const h = makeHarness(dir, {
        toggleTimeoutMs: 180,
        toggleErrGraceMs: 50,
        togglePollMs: 20,
        toggleRecheckMs: 80,
        readFile: (f) => fastRead(h.wsDir, f),
      });
      h.setLive([
        {
          sessionId: 's1',
          idle: true,
          query: makeFakeQuery({
            onToggle: async () => {
              await sleep(160);
              throw new Error('Server not found: S');
            },
          }),
          markSynced() {},
        },
      ]);
      await assert.rejects(
        () => h.catalog.toggleMcpInWorkspace({ cwd: h.wsDir, name: 'S', enabled: false }),
        (err) => {
          assertTimeout504(err, 0);
          return true;
        },
      );
      assert.equal(h.queryCalls, 0, '分支 A: 进入中和进程前已超时，禁止起中和进程');
      assert.deepEqual(await waitWriteIdle(h.catalog), { running: 0, queued: 0 });
    }

    // 分支 B：会话在临近超时时中途退出，退出复核回读返回未变时已越过总时限，切中和进程前必须拦截
    {
      const toggleGate = deferred();
      let claudeReads = 0;
      const h = makeHarness(dir, {
        toggleTimeoutMs: 180,
        togglePollMs: 20,
        toggleRecheckMs: 120,
        readFile: async (file) => {
          if (file.endsWith('.claude.json')) {
            claudeReads += 1;
            if (claudeReads >= 2) await sleep(40);
            return makeClaudeJson({ wsKey: h.wsDir, disabled: [] });
          }
          if (file.endsWith('.mcp.json')) return '{}';
          throw makeEnoent(file);
        },
      });
      h.setLive([
        {
          sessionId: 's1',
          idle: true,
          query: makeFakeQuery({ onToggle: async () => await toggleGate.promise }),
          markSynced() {},
        },
      ]);
      try {
        const outcomeP = captureOutcome(
          h.catalog.toggleMcpInWorkspace({ cwd: h.wsDir, name: 'S', enabled: false }),
        );
        await sleep(155);
        h.setLive([]);
        const out = await outcomeP;
        assert.equal(out.ok, false, '分支 B: 预期抛出 504 CLI_TIMEOUT');
        assertTimeout504(out.error, 0);
        assert.equal(h.queryCalls, 0, '分支 B: 中途退出后总时限已耗尽，禁止起中和进程');
        assert.deepEqual(await waitWriteIdle(h.catalog), { running: 0, queued: 0 });
      } finally {
        toggleGate.resolve();
      }
    }

    // 分支 C：会话接近总时限时回应成功未变，经过 toggleOkGraceMs 后已超总时限
    {
      const h = makeHarness(dir, {
        toggleTimeoutMs: 180,
        toggleOkGraceMs: 60,
        togglePollMs: 20,
        toggleRecheckMs: 80,
        readFile: (f) => fastRead(h.wsDir, f),
      });
      h.setLive([
        {
          sessionId: 's1',
          idle: true,
          query: makeFakeQuery({
            onToggle: async () => {
              await sleep(150);
            },
          }),
          markSynced() {},
        },
      ]);
      await assert.rejects(
        () => h.catalog.toggleMcpInWorkspace({ cwd: h.wsDir, name: 'S', enabled: false }),
        (err) => {
          assertTimeout504(err, 0);
          return true;
        },
      );
      assert.equal(h.queryCalls, 0, '分支 C: 回应成功未变且过宽限期后已超总时限，禁止起中和进程');
      assert.deepEqual(await waitWriteIdle(h.catalog), { running: 0, queued: 0 });
    }
  });
});

test('T05: 开头读存档耗时超总时限（未超 toggleRecheckMs）——未达标报 504 不调会话；已达标直接成功', async () => {
  await withTempDir('r256-tg-t05-', async (dir) => {
    // A: 未达目标态（普通与插件）
    for (const name of ['S', 'plugin:demo:srv']) {
      let sessionToggleCalls = 0;
      const h = makeHarness(dir, {
        toggleTimeoutMs: 120,
        toggleRecheckMs: 500,
        togglePollMs: 20,
        readFile: async (file) => {
          if (file.endsWith('.claude.json')) {
            await sleep(180); // > toggleTimeoutMs(120) 且 < toggleRecheckMs(500)
            return makeClaudeJson({ wsKey: h.wsDir, disabled: [] });
          }
          if (file.endsWith('.mcp.json')) return '{}';
          throw makeEnoent(file);
        },
      });
      h.setLive([
        {
          sessionId: 's1',
          idle: true,
          query: makeFakeQuery({
            onToggle: async () => {
              sessionToggleCalls += 1;
            },
          }),
          markSynced() {},
        },
      ]);

      await assert.rejects(
        () => h.catalog.toggleMcpInWorkspace({ cwd: h.wsDir, name, enabled: false }),
        (err) => {
          assertTimeout504(err, 0);
          return true;
        },
      );
      assert.equal(sessionToggleCalls, 0, `${name}: 开头读存档超总时限不得调用会话 toggleMcpServer`);
      assert.equal(h.queryCalls, 0, `${name}: 开头读存档超总时限不得启动中和进程`);
      assert.equal(h.bumpCalls, 0);
      assert.deepEqual(await waitWriteIdle(h.catalog), { running: 0, queued: 0 });
    }

    // B: 开头读存档耗时超总时限但已达目标状态 -> 直接成功
    {
      let sessionToggleCalls = 0;
      const h = makeHarness(dir, {
        toggleTimeoutMs: 120,
        toggleRecheckMs: 500,
        readFile: async (file) => {
          if (file.endsWith('.claude.json')) {
            await sleep(180);
            return makeClaudeJson({ wsKey: h.wsDir, disabled: ['S'] });
          }
          if (file.endsWith('.mcp.json')) return '{}';
          throw makeEnoent(file);
        },
      });
      h.setLive([
        {
          sessionId: 's1',
          idle: true,
          query: makeFakeQuery({
            onToggle: async () => {
              sessionToggleCalls += 1;
            },
          }),
          markSynced() {},
        },
      ]);

      const res = await h.catalog.toggleMcpInWorkspace({ cwd: h.wsDir, name: 'S', enabled: false });
      assert.deepEqual(res, { ok: true, name: 'S', cwd: h.wsDir, enabled: false });
      assert.equal(sessionToggleCalls, 0);
      assert.equal(h.queryCalls, 0);
      assert.deepEqual(await waitWriteIdle(h.catalog), { running: 0, queued: 0 });
    }
  });
});

test('T06: 临界点落盘成功——回读刚好在总时限到达瞬间读到目标状态，返回成功对象', async () => {
  await withTempDir('r256-tg-t06-', async (dir) => {
    for (const name of ['S', 'plugin:demo:srv']) {
      let claudeReads = 0;
      const h = makeHarness(dir, {
        toggleTimeoutMs: 180,
        togglePollMs: 25,
        toggleOkGraceMs: 100,
        toggleRecheckMs: 400,
        readFile: async (file) => {
          if (file.endsWith('.claude.json')) {
            claudeReads += 1;
            if (claudeReads === 1) return makeClaudeJson({ wsKey: h.wsDir, disabled: [] });
            // 刚好在总时限到达后的最终复核窗口内完成落盘
            await sleep(210);
            return makeClaudeJson({ wsKey: h.wsDir, disabled: [name] });
          }
          if (file.endsWith('.mcp.json')) return '{}';
          throw makeEnoent(file);
        },
      });
      h.setLive([
        { sessionId: 's1', idle: true, query: makeFakeQuery(), markSynced() {} },
      ]);

      const res = await h.catalog.toggleMcpInWorkspace({ cwd: h.wsDir, name, enabled: false });
      assert.deepEqual(res, { ok: true, name, cwd: h.wsDir, enabled: false });
      assert.equal(h.queryCalls, 0);
      assert.equal(h.bumpCalls, 1);
      assert.deepEqual(await waitWriteIdle(h.catalog), { running: 0, queued: 0 });
    }
  });
});

test('T07: 原有契约回归——未到总时限时普通服务器会话无变化切中和进程仍未变报 503 PROBE_CLOSED', async () => {
  await withTempDir('r256-tg-t07-', async (dir) => {
    const h = makeHarness(dir, {
      toggleTimeoutMs: 3000,
      toggleOkGraceMs: 80,
      togglePollMs: 20,
      readFile: async (file) => {
        if (file.endsWith('.claude.json')) return makeClaudeJson({ wsKey: h.wsDir, disabled: [] });
        if (file.endsWith('.mcp.json')) return '{}';
        throw makeEnoent(file);
      },
      _onQuery: () => makeFakeQuery({ onToggle: async () => {} }),
    });
    h.setLive([{ sessionId: 's1', idle: true, query: makeFakeQuery(), markSynced() {} }]);

    await assert.rejects(
      () => h.catalog.toggleMcpInWorkspace({ cwd: h.wsDir, name: 'S', enabled: false }),
      (err) => {
        assert.ok(err instanceof CatalogError);
        assert.equal(err.status, 503);
        assert.equal(err.code, 'PROBE_CLOSED');
        assert.equal(err.message, '命令行报告已完成,但读到的命令行配置没有变化;状态以重新读取为准');
        return true;
      },
    );
    assert.equal(h.queryCalls, 1, '普通服务器在未超时无变化时应恰切中和进程 1 次');
    assert.equal(h.lastQueryOptions?.strictMcpConfig, true);
    assert.deepEqual(h.lastQueryOptions?.mcpServers, {});
    assert.deepEqual(await waitWriteIdle(h.catalog), { running: 0, queued: 0 });
  });
});

test('T08: 原有契约回归——未到总时限时插件服务器会话无变化报 503 PROBE_CLOSED 且 0 次中和进程', async () => {
  await withTempDir('r256-tg-t08-', async (dir) => {
    const h = makeHarness(dir, {
      toggleTimeoutMs: 3000,
      toggleOkGraceMs: 80,
      togglePollMs: 20,
      readFile: async (file) => {
        if (file.endsWith('.claude.json')) return makeClaudeJson({ wsKey: h.wsDir, disabled: [] });
        if (file.endsWith('.mcp.json')) return '{}';
        throw makeEnoent(file);
      },
    });
    h.setLive([{ sessionId: 's1', idle: true, query: makeFakeQuery(), markSynced() {} }]);

    await assert.rejects(
      () => h.catalog.toggleMcpInWorkspace({ cwd: h.wsDir, name: 'plugin:demo:srv', enabled: false }),
      (err) => {
        assert.ok(err instanceof CatalogError);
        assert.equal(err.status, 503);
        assert.equal(err.code, 'PROBE_CLOSED');
        assert.equal(err.message, '命令行报告已完成,但读到的命令行配置没有变化;状态以重新读取为准');
        return true;
      },
    );
    assert.equal(h.queryCalls, 0, '插件服务器不得切中和进程');
    assert.deepEqual(await waitWriteIdle(h.catalog), { running: 0, queued: 0 });
  });
});

test('T09: 原有契约回归——未到总时限时插件服务器会话中途退出且复核确认未变报 409 NEEDS_SESSION', async () => {
  await withTempDir('r256-tg-t09-', async (dir) => {
    const toggleGate = deferred();
    const h = makeHarness(dir, {
      toggleTimeoutMs: 3000,
      togglePollMs: 20,
      readFile: async (file) => {
        if (file.endsWith('.claude.json')) return makeClaudeJson({ wsKey: h.wsDir, disabled: [] });
        if (file.endsWith('.mcp.json')) return '{}';
        throw makeEnoent(file);
      },
    });
    h.setLive([
      {
        sessionId: 's1',
        idle: true,
        query: makeFakeQuery({ onToggle: async () => await toggleGate.promise }),
        markSynced() {},
      },
    ]);

    try {
      const outcomeP = captureOutcome(
        h.catalog.toggleMcpInWorkspace({
          cwd: h.wsDir,
          name: 'plugin:demo:srv',
          enabled: false,
        }),
      );
      await sleep(50);
      h.setLive([]);

      const out = await outcomeP;
      assert.equal(out.ok, false, '预期抛出 409 NEEDS_SESSION');
      assert.ok(out.error instanceof CatalogError);
      assert.equal(out.error.status, 409);
      assert.equal(out.error.code, 'NEEDS_SESSION');
      assert.equal(
        out.error.message,
        '插件带的服务器要在这个工作区有运行中的会话时才能停用或启用;先在这个工作区发一条消息再试',
      );
      assert.equal(h.queryCalls, 0);
      assert.deepEqual(await waitWriteIdle(h.catalog), { running: 0, queued: 0 });
    } finally {
      toggleGate.resolve();
    }
  });
});

test('T10: 原有契约回归——无会话中和进程超时关机复核（关机前落盘成功 vs 未落盘 504）与超时后写锁恢复', async () => {
  await withTempDir('r256-tg-t10-', async (dir) => {
    // A: 关机前完成落盘 -> 返回成功
    {
      let diskDisabled = [];
      let neutralClosed = false;
      const hangToggle = deferred();
      const h = makeHarness(dir, {
        toggleTimeoutMs: 200,
        togglePollMs: 25,
        toggleRecheckMs: 200,
        readFile: async (file) => {
          if (file.endsWith('.claude.json')) {
            return makeClaudeJson({ wsKey: h.wsDir, disabled: diskDisabled });
          }
          if (file.endsWith('.mcp.json')) return '{}';
          throw makeEnoent(file);
        },
        _onQuery: () =>
          makeFakeQuery({
            onToggle: async () => await hangToggle.promise,
            onClose: () => {
              neutralClosed = true;
              diskDisabled = ['S'];
            },
          }),
      });
      h.setLive([]);

      try {
        const res = await h.catalog.toggleMcpInWorkspace({ cwd: h.wsDir, name: 'S', enabled: false });
        assert.equal(neutralClosed, true, '中和进程超时必须先关闭进程再复核');
        assert.deepEqual(res, { ok: true, name: 'S', cwd: h.wsDir, enabled: false });
        assert.equal(h.queryCalls, 1);
        assert.deepEqual(await waitWriteIdle(h.catalog), { running: 0, queued: 0 });
      } finally {
        hangToggle.resolve();
      }
    }

    // B: 关机后仍未落盘 -> 报 504 CLI_TIMEOUT，且紧随其后的正常请求不被写锁阻塞
    {
      let diskDisabled = [];
      let neutralClosed = false;
      const hangToggle = deferred();
      let round = 0;
      const h = makeHarness(dir, {
        toggleTimeoutMs: 200,
        togglePollMs: 25,
        toggleRecheckMs: 200,
        readFile: async (file) => {
          if (file.endsWith('.claude.json')) {
            return makeClaudeJson({ wsKey: h.wsDir, disabled: diskDisabled });
          }
          if (file.endsWith('.mcp.json')) return '{}';
          throw makeEnoent(file);
        },
        _onQuery: () => {
          round += 1;
          if (round === 1) {
            return makeFakeQuery({
              onToggle: async () => await hangToggle.promise,
              onClose: () => {
                neutralClosed = true;
              },
            });
          }
          return makeFakeQuery({
            onToggle: async () => {
              diskDisabled = ['S'];
            },
          });
        },
      });
      h.setLive([]);

      try {
        await assert.rejects(
          () => h.catalog.toggleMcpInWorkspace({ cwd: h.wsDir, name: 'S', enabled: false }),
          (err) => {
            assertTimeout504(err, 0);
            return true;
          },
        );
        assert.equal(neutralClosed, true);
        assert.deepEqual(await waitWriteIdle(h.catalog), { running: 0, queued: 0 });

        // 紧随超时之后的新请求必须正常通过，证明写锁已彻底释放
        const followUp = await h.catalog.toggleMcpInWorkspace({ cwd: h.wsDir, name: 'S', enabled: false });
        assert.deepEqual(followUp, { ok: true, name: 'S', cwd: h.wsDir, enabled: false });
        assert.deepEqual(await waitWriteIdle(h.catalog), { running: 0, queued: 0 });
      } finally {
        hangToggle.resolve();
      }
    }
  });
});
