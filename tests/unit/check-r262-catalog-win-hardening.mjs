#!/usr/bin/env node
// r262 (R229-7 + R230-3 + R230-2 + R249-27): native-catalog Windows/降级加固 + http/sse 批准行 url 锁定测试
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'r262-cat-'));
process.env.HOME = path.join(TMP, 'home');
process.env.USERPROFILE = process.env.HOME;
fs.mkdirSync(process.env.HOME, { recursive: true });

const { createNativeCatalog, sameCatalogPath } = await import('../../server/services/native-catalog.js');
const { mcpjsonStatus } = await import('../../server/services/mcpjson-approval.js');
const { mcpjsonCommandLine } = await import('../../client/src/utils/mcpjsonApproval.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const put = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  return file;
};
const errOf = async (p) => { try { await p; return null; } catch (e) { return e; } };

function makeMinimalSdk({ onSpawn, initResult = { commands: [], agents: ['helper'] }, toggleFn } = {}) {
  let seq = 0;
  return function sdkQuery({ options }) {
    const id = ++seq;
    if (onSpawn) onSpawn(options, id);
    let closed = false;
    let end;
    const done = new Promise((r) => { end = r; });
    return {
      async initializationResult() { return initResult; },
      async mcpServerStatus() { return []; },
      async toggleMcpServer(name, enabled) {
        if (toggleFn) return toggleFn(name, enabled);
      },
      close() { closed = true; end(); },
      [Symbol.asyncIterator]() {
        return { next: async () => { if (!closed) await done; return { value: undefined, done: true }; } };
      },
    };
  };
}

let passed = 0;

try {
  // T1 (R229-7): 平台感知路径比较 sameCatalogPath & workspaceChain/projectAgentIndex 不越界
  {
    assert.equal(typeof sameCatalogPath, 'function', 'native-catalog 须导出 sameCatalogPath');
    assert.equal(sameCatalogPath('C:\\Users\\Alice\\Proj', 'c:/users/alice/proj/', 'win32'), true, 'win32 大小写与斜杠不敏感');
    assert.equal(sameCatalogPath('C:\\Users\\Alice', 'c:\\users\\alice\\', 'win32'), true, 'win32 尾斜杠不敏感');
    assert.equal(sameCatalogPath('C:\\Users\\Alice\\a', 'C:\\Users\\Alice\\b', 'win32'), false);
    assert.equal(sameCatalogPath('/Users/Alice/Proj', '/users/alice/proj', 'darwin'), false, 'posix 保持大小写敏感');
    assert.equal(sameCatalogPath('/Users/Alice/Proj/', '/Users/Alice/Proj', 'darwin'), true);

    // 验证源码中 workspaceChain 与 projectAgentIndex 使用 sameCatalogPath / 平台感知比较而非直接 ===
    const src = fs.readFileSync(new URL('../../server/services/native-catalog.js', import.meta.url), 'utf8');
    const wcIdx = src.indexOf('function workspaceChain(');
    assert.ok(wcIdx > 0);
    const wcSlice = src.slice(wcIdx, wcIdx + 600);
    assert.match(wcSlice, /sameCatalogPath\(/, 'workspaceChain 须用 sameCatalogPath 比较 home');
    const paIdx = src.indexOf('async function projectAgentIndex(');
    assert.ok(paIdx > 0);
    const paSlice = src.slice(paIdx, paIdx + 700);
    assert.match(paSlice, /sameCatalogPath\(/, 'projectAgentIndex 须用 sameCatalogPath 跳过个人 agents 目录');
    passed += 1;
  }

  // T2 (R230-3a): Windows 下 readJsonObject 遇 EBUSY/EPERM/EACCES 重试 1-2 次恢复
  {
    const home = path.join(TMP, 't2-home');
    const ws = path.join(TMP, 't2-ws');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(ws, { recursive: true });
    const cfgPath = path.join(home, '.claude.json');
    put(cfgPath, { mcpServers: { S: { command: '/bin/s', args: [] } }, projects: { [ws]: { disabledMcpServers: ['S'] } } });
    put(path.join(ws, '.mcp.json'), {});

    let attempts = 0;
    const flakyRead = async (file, maxBytes) => {
      if (file === cfgPath) {
        attempts += 1;
        if (attempts <= 2) throw Object.assign(new Error('EBUSY'), { code: attempts === 1 ? 'EBUSY' : 'EPERM' });
      }
      return fs.promises.readFile(file, 'utf8');
    };
    const catWin = createNativeCatalog({
      platform: 'win32',
      home: () => home,
      env: () => ({}),
      resolveWorkspace: (p) => ({ ok: true, lexical: p }),
      isTrusted: async () => true,
      readFile: flakyRead,
      winRetryDelaysMs: [5, 10],
    });
    const st = await catWin.readStoredMcpConfig(ws);
    assert.equal(st.unreadable, undefined, 'win32 瞬时 EBUSY/EPERM 重试后应读出配置');
    assert.deepEqual(st.disabled, ['S']);
    assert.equal(attempts, 3, '应重试 2 次后在第 3 次读出');

    // posix 下不重试
    let posixAttempts = 0;
    const catPosix = createNativeCatalog({
      platform: 'darwin',
      home: () => home,
      env: () => ({}),
      resolveWorkspace: (p) => ({ ok: true, lexical: p }),
      isTrusted: async () => true,
      readFile: async (file) => {
        if (file === cfgPath) {
          posixAttempts += 1;
          throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
        }
        return fs.promises.readFile(file, 'utf8');
      },
      winRetryDelaysMs: [5, 10],
    });
    const stPosix = await catPosix.readStoredMcpConfig(ws);
    assert.equal(stPosix.unreadable, true);
    assert.equal(posixAttempts, 1, '非 win32 不应对 EBUSY 重试');
    passed += 1;
  }

  // T3 (R230-3b): execDetails 正常退出回调不补 watchExit / 不误杀
  {
    const home = path.join(TMP, 't3-home');
    fs.mkdirSync(home, { recursive: true });
    const neutral = path.join(TMP, 't3-neutral');
    fs.mkdirSync(neutral, { recursive: true });
    const killed = [];
    const cat = createNativeCatalog({
      platform: 'darwin',
      home: () => home,
      env: () => ({}),
      neutralDir: () => neutral,
      resolveCli: () => '/usr/bin/fake-claude',
      closeGraceMs: 20,
      alive: () => true,
      killTree: (pid) => { killed.push(pid); },
      execFile: (_cli, _args, _opts, cb) => {
        const fakeChild = { pid: 424242, stdin: { end() {} }, kill() {} };
        setTimeout(() => cb(null, 'Name: demo\nVersion: 1.0.0\n', ''), 10);
        return fakeChild;
      },
    });
    const res = await cat.readPluginDetails('demo@mkt');
    assert.equal(res.name, 'demo@mkt');
    assert.equal(cat.ownProbePids().has(424242), false, '正常回调退出后应立即从 ownPids 移除');
    await sleep(100);
    assert.deepEqual(killed, [], 'execDetails 正常退出不应补 watchExit 调用 killTree');
    passed += 1;
  }

  // T4 (R230-3c): watchExit / closeAndWait 检测 PID 复用不误杀新进程，真实残留进程仍正常清理
  {
    const home = path.join(TMP, 't4-home');
    const ws = path.join(TMP, 't4-ws');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(ws, { recursive: true });
    put(path.join(home, '.claude.json'), { mcpServers: { S: { command: '/bin/s', args: [] } }, projects: { [ws]: { disabledMcpServers: [] } } });
    put(path.join(ws, '.mcp.json'), {});

    const killedReused = [];
    let tNow = 1_000_000;
    const catReused = createNativeCatalog({
      platform: 'darwin',
      home: () => home,
      env: () => ({}),
      resolveWorkspace: (p) => ({ ok: true, lexical: p }),
      isTrusted: async () => true,
      resolveCli: () => '/usr/bin/fake-claude',
      closeGraceMs: 30,
      now: () => tNow,
      alive: () => true,
      startTimeOf: async () => tNow + 5000, // 远晚于 spawnedAt + 2000 => PID 已被新进程复用
      killTree: (pid) => { killedReused.push(pid); },
      query: makeMinimalSdk({
        onSpawn: (opts) => { opts.onProcessSpawned?.(515151); },
        toggleFn: async () => {
          put(path.join(home, '.claude.json'), { mcpServers: { S: { command: '/bin/s', args: [] } }, projects: { [ws]: { disabledMcpServers: ['S'] } } });
        },
      }),
    });
    const r1 = await catReused.toggleMcpInWorkspace({ cwd: ws, name: 'S', enabled: false });
    assert.equal(r1.ok, true);
    tNow += 100;
    await sleep(300);
    assert.deepEqual(killedReused, [], 'PID 已被新进程复用时严禁调用 killTree');
    assert.equal(catReused.ownProbePids().has(515151), false, '判定 PID 复用后应从 ownPids 移除');

    // 对照组：原进程确实还在（startTime <= spawnedAt + 2000）应正常 killTree
    put(path.join(home, '.claude.json'), { mcpServers: { S: { command: '/bin/s', args: [] } }, projects: { [ws]: { disabledMcpServers: [] } } });
    const killedReal = [];
    let tNow2 = 2_000_000;
    let aliveReal = true;
    const catReal = createNativeCatalog({
      platform: 'darwin',
      home: () => home,
      env: () => ({}),
      resolveWorkspace: (p) => ({ ok: true, lexical: p }),
      isTrusted: async () => true,
      resolveCli: () => '/usr/bin/fake-claude',
      closeGraceMs: 30,
      now: () => tNow2,
      alive: () => aliveReal,
      startTimeOf: async () => 2_000_000 - 100, // 与 spawnedAt 一致 => 原进程仍在
      killTree: (pid) => { killedReal.push(pid); aliveReal = false; },
      query: makeMinimalSdk({
        onSpawn: (opts) => { opts.onProcessSpawned?.(515152); },
        toggleFn: async () => {
          put(path.join(home, '.claude.json'), { mcpServers: { S: { command: '/bin/s', args: [] } }, projects: { [ws]: { disabledMcpServers: ['S'] } } });
        },
      }),
    });
    const r2 = await catReal.toggleMcpInWorkspace({ cwd: ws, name: 'S', enabled: false });
    assert.equal(r2.ok, true);
    tNow2 += 100;
    await sleep(350);
    assert.deepEqual(killedReal, [515152], '确认是原进程残留时应正常 killTree');
    passed += 1;
  }

  // T5 (R230-2): BOM 剥离 + .mcp.json 损坏独立降级，不牵连 .claude.json 开关
  {
    const home = path.join(TMP, 't5-home');
    const ws = path.join(TMP, 't5-ws');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(ws, { recursive: true });

    // BOM 剥离
    const bomCfg = '\uFEFF' + JSON.stringify({
      mcpServers: { 'u.dot': { command: '/opt/u', args: [] }, S1: { command: '/opt/s1', args: [] } },
      projects: { [ws]: { disabledMcpServers: ['S1'] } },
    });
    const bomMcp = '\uFEFF' + JSON.stringify({ mcpServers: { P1: { command: '/opt/p1', args: [] } } });
    put(path.join(home, '.claude.json'), bomCfg);
    put(path.join(ws, '.mcp.json'), bomMcp);

    const cat = createNativeCatalog({
      platform: 'darwin',
      home: () => home,
      env: () => ({}),
      resolveWorkspace: (p) => ({ ok: true, lexical: p }),
      isTrusted: async () => true,
      resolveCli: () => '/usr/bin/fake-claude',
      query: makeMinimalSdk({
        toggleFn: async (name, enabled) => {
          const j = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8').replace(/^\uFEFF/, ''));
          const set = new Set(j.projects[ws].disabledMcpServers);
          if (enabled) set.delete(name); else set.add(name);
          j.projects[ws].disabledMcpServers = [...set];
          put(path.join(home, '.claude.json'), j);
        },
      }),
    });

    const stBom = await cat.readStoredMcpConfig(ws);
    assert.equal(stBom.unreadable, undefined, '带 UTF-8 BOM 的配置应正常解析');
    assert.deepEqual(stBom.disabled, ['S1']);
    assert.deepEqual(stBom.projectNames, ['P1']);

    // .mcp.json 损坏：不牵连 .claude.json
    put(path.join(ws, '.mcp.json'), '{broken-json');
    const stDeg = await cat.readStoredMcpConfig(ws);
    assert.equal(stDeg.unreadable, undefined, '.mcp.json 损坏不应令整体 unreadable');
    assert.equal(stDeg.projectMcpUnreadable, true, '应标记 projectMcpUnreadable');
    assert.deepEqual(stDeg.disabled, ['S1']);
    assert.deepEqual(stDeg.projectNames, []);

    const wsState = await cat.readWorkspaceMcpState({ cwd: ws });
    assert.equal(wsState.error, null, 'readWorkspaceMcpState 不因坏 .mcp.json 报 STORE_UNREADABLE');
    assert.deepEqual(wsState.disabled, ['S1']);
    assert.equal(wsState.projectMcpUnreadable, true);

    // 停用/启用 .claude.json 里的服务器照常成功
    const tog = await cat.toggleMcpInWorkspace({ cwd: ws, name: 'S1', enabled: true });
    assert.equal(tog.ok, true);
    assert.equal(tog.enabled, true);

    // allowEntryFor: user 层能找到的照常放行；找不到的因 .mcp.json 不可读才报 STORE_UNREADABLE
    assert.deepEqual(await cat.allowEntryFor(ws, 'u.dot'), { serverCommand: ['/opt/u'] });
    const eMiss = await errOf(cat.allowEntryFor(ws, 'only.in.mcp'));
    assert.equal(eMiss?.code, 'STORE_UNREADABLE');

    // .claude.json 自身损坏时仍必须报错 unreadable / 503
    put(path.join(home, '.claude.json'), '{broken-global');
    put(path.join(ws, '.mcp.json'), {});
    const stGlobalBad = await cat.readStoredMcpConfig(ws);
    assert.deepEqual(stGlobalBad, { unreadable: true });
    passed += 1;
  }

  // T6 (R249-27): http/sse .mcp.json 服务器在 commands 带出 url，且 mcpjsonCommandLine 回落显示 url
  {
    const ws = path.join(TMP, 't6-ws');
    fs.mkdirSync(ws, { recursive: true });
    put(path.join(ws, '.mcp.json'), {
      mcpServers: {
        stdioSrv: { command: 'npx', args: ['-y', '@demo/mcp'] },
        httpSrv: { type: 'http', url: 'https://mcp.example.com/rpc' },
        sseSrv: { type: 'sse', url: '  https://sse.example.com/events  ' },
        emptySrv: { type: 'http', url: '   ' },
      },
    });
    const st = await mcpjsonStatus(ws, {
      info: { trusted: true, directory: ws, root: ws, inGit: false },
      home: path.join(TMP, 't6-home'),
      env: {},
    });
    assert.deepEqual(st.commands.stdioSrv, { command: 'npx', args: ['-y', '@demo/mcp'] });
    assert.deepEqual(st.commands.httpSrv, { url: 'https://mcp.example.com/rpc' });
    assert.deepEqual(st.commands.sseSrv, { url: 'https://sse.example.com/events' });
    assert.equal('emptySrv' in st.commands, false, '空白 url 不进 commands');

    assert.equal(mcpjsonCommandLine({ command: 'npx', args: ['-y', 'pkg'] }), 'npx -y pkg');
    assert.equal(mcpjsonCommandLine({ url: 'https://mcp.example.com/rpc' }), 'https://mcp.example.com/rpc');
    assert.equal(mcpjsonCommandLine({ url: '  https://sse.example.com  ' }), 'https://sse.example.com');
    assert.equal(mcpjsonCommandLine({ command: 'node', args: ['a.js'], url: 'https://ignored' }), 'node a.js');
    assert.equal(mcpjsonCommandLine({ url: '   ' }), '');
    assert.equal(mcpjsonCommandLine(null), '');
    passed += 1;
  }

  console.log(`check-r262-catalog-win-hardening: PASS (${passed} groups)`);
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}
