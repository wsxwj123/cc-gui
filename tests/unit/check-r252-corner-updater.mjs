#!/usr/bin/env node
// r252【单测】:右下角就地后台更新 store 防重、CLI 更新中拦截 GUI 重启、后端半装期路径保护。
// Run: node tests/unit/check-r252-corner-updater.mjs
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const WORKTREE = fileURLToPath(new URL('../..', import.meta.url));

const {
  useUpdateStore,
  setUpdateStoreAdapters,
  UPDATE_STREAM_MAX_RECONNECT,
  METHOD_LABEL,
  pickAssetForPlatform,
  describeAssetTarget,
  startGuiAutoUpdate,
  startGuiDownload,
  restartGuiApp,
  doUpdateStream,
  startCcUpdate,
  reconcileCcUpdate,
  syncPollResults,
  dismissCornerFinished,
  summarizeDualUpdateStatus,
} = await import('../../client/src/stores/updateStore.js');

function makeControlledNdjsonResponse() {
  let controller;
  const body = new ReadableStream({
    start(c) { controller = c; },
  });
  const enc = new TextEncoder();
  return {
    response: new Response(body, {
      status: 200,
      headers: { 'Content-Type': 'application/x-ndjson' },
    }),
    push(obj) { controller.enqueue(enc.encode(JSON.stringify(obj) + '\n')); },
    close() { controller.close(); },
  };
}

// ── 1. 纯函数与常量导出 ────────────────────────────────────────────────────
{
  assert.equal(UPDATE_STREAM_MAX_RECONNECT, 3, 'r252: 重连上限常量导出');
  assert.equal(METHOD_LABEL.npm, 'npm', 'r252: METHOD_LABEL 导出');
  const dmg = { name: 'CC-GUI_9.9.9_aarch64.dmg', url: 'https://example.com/a.dmg', size: 10 * 1048576 };
  const exe = { name: 'CC-GUI_9.9.9_x64-setup.exe', url: 'https://example.com/a.exe', size: 10 * 1048576 };
  assert.equal(pickAssetForPlatform([dmg, exe], 'darwin')?.name, dmg.name, 'r252: darwin 选 dmg');
  assert.equal(pickAssetForPlatform([dmg, exe], 'win32')?.name, exe.name, 'r252: win32 选 exe');
  assert.match(describeAssetTarget(dmg, 'darwin'), /Apple Silicon/, 'r252: 描述 Apple Silicon 资产');
}

// ── 2. startGuiAutoUpdate 防重与 localBuild 硬禁止 ─────────────────────────
{
  useUpdateStore.getState().resetForTests();
  let checkCalls = 0;
  let releaseDownload;

  setUpdateStoreAdapters({
    checkTauriUpdate: async () => {
      checkCalls += 1;
      return {
        downloadAndInstall: async (cb) => {
          cb({ event: 'Started', data: { contentLength: 100 } });
          cb({ event: 'Progress', data: { chunkLength: 40 } });
          await new Promise((r) => { releaseDownload = r; });
          cb({ event: 'Finished', data: {} });
        },
      };
    },
  });

  // guiInfo 未加载时 fail-closed，绝不盲目发起更新
  await startGuiAutoUpdate();
  assert.equal(checkCalls, 0, 'r252: guiInfo 未加载时 fail-closed，不得发起自动更新');

  // localBuild=true 硬禁止
  syncPollResults({ guiData: { currentVersion: '0.2.480', latestVersion: '9.9.9', hasUpdate: true, localBuild: true } });
  await startGuiAutoUpdate();
  assert.equal(checkCalls, 0, 'r252: localBuild=true 时绝不发起自动更新');
  assert.equal(useUpdateStore.getState().guiAu.status, 'idle');

  // 正常版防重：同时触发两次只调用 1 次 updater
  syncPollResults({ guiData: { currentVersion: '0.2.480', latestVersion: '9.9.9', hasUpdate: true, localBuild: false } });
  const p1 = startGuiAutoUpdate();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(useUpdateStore.getState().guiAu.status, 'downloading', 'r252: 进入下载态');
  assert.equal(useUpdateStore.getState().guiAu.percent, 40, 'r252: 进度实时写入 store');
  const p2 = startGuiAutoUpdate();
  releaseDownload();
  await Promise.all([p1, p2]);
  assert.equal(checkCalls, 1, 'r252: 下载中重复触发 startGuiAutoUpdate 不得重发');
  assert.equal(useUpdateStore.getState().guiAu.status, 'ready', 'r252: 下载完成后置 ready');
}

// ── 3. startGuiDownload 防重与 NDJSON 消费 ─────────────────────────────────
{
  useUpdateStore.getState().resetForTests();
  let dlCalls = 0;
  const stream = makeControlledNdjsonResponse();
  setUpdateStoreAdapters({
    fetch: async (url) => {
      assert.equal(url, '/api/download-update');
      dlCalls += 1;
      return stream.response;
    },
  });

  const asset = { name: 'CC-GUI_9.9.9_aarch64.dmg', url: 'https://example.com/a.dmg', size: 100 };
  syncPollResults({ guiData: { currentVersion: '0.2.480', latestVersion: '9.9.9', hasUpdate: true, localBuild: false, serverPlatform: 'darwin', assets: [asset] } });

  const p1 = startGuiDownload(asset);
  stream.push({ type: 'progress', received: 50, total: 100 });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(useUpdateStore.getState().guiDl.status, 'downloading');
  assert.equal(useUpdateStore.getState().guiDl.percent, 50);

  // 下载中重复触发被拦
  await startGuiDownload(asset);
  assert.equal(dlCalls, 1, 'r252: 下载中重复调用 startGuiDownload 不得重下');

  stream.push({ type: 'done', path: '/tmp/a.dmg', platform: 'darwin' });
  stream.close();
  await p1;
  assert.equal(useUpdateStore.getState().guiDl.status, 'done');
  assert.equal(useUpdateStore.getState().guiDl.path, '/tmp/a.dmg');

  // dismissCornerFinished 清理已完成态
  dismissCornerFinished();
  assert.equal(useUpdateStore.getState().guiDl.status, 'idle');
  assert.equal(useUpdateStore.getState().cornerDismissed, true);
}

// ── 4. CLI 更新单飞防重 + CLI 更新中拦截 GUI 重启 ──────────────────────────
{
  useUpdateStore.getState().resetForTests();
  let streamCalls = 0;
  let attachCalls = 0;
  let statusCalls = 0;
  let restartCalls = 0;
  let serverRunning = true;
  const confirmMsgs = [];
  const stream = makeControlledNdjsonResponse();

  setUpdateStoreAdapters({
    reconnectBackoffMs: 0,
    confirmDialog: async (msg) => {
      confirmMsgs.push(msg);
      return true;
    },
    invokeTauri: async (cmd) => {
      if (cmd === 'restart_app') restartCalls += 1;
    },
    fetch: async (url) => {
      if (url === '/api/claude-update/stream') {
        streamCalls += 1;
        return stream.response;
      }
      if (url === '/api/claude-update/attach') {
        attachCalls += 1;
        return new Response('', { status: 200 });
      }
      if (url === '/api/claude-update/status') {
        statusCalls += 1;
        return new Response(JSON.stringify({ status: serverRunning ? 'running' : 'done', running: serverRunning, log: ['STEP-1'] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });

  syncPollResults({
    ccData: {
      currentVersion: '2.1.300',
      latestVersion: '9.9.9',
      hasUpdate: true,
      installed: true,
      method: 'native',
      updateCommand: 'claude upgrade',
      crossChannel: false,
    },
  });

  const runP = startCcUpdate();
  stream.push({ type: 'start', command: 'claude upgrade' });
  stream.push({ type: 'log', line: 'STEP-1' });
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(useUpdateStore.getState().ccRunning, true, 'r252: CLI 更新运行中');
  assert.equal(streamCalls, 1, 'r252: 启动流仅发 1 次');

  // 运行中重复调用 doUpdateStream / startCcUpdate / reconcileCcUpdate 全部单飞拦截
  await doUpdateStream({ attach: true });
  await startCcUpdate();
  await reconcileCcUpdate();
  assert.equal(streamCalls, 1, 'r252: 运行中绝不重复发 /stream');
  assert.equal(attachCalls, 0, 'r252: 已有消费流在读时绝不重复发 /attach');
  assert.equal(statusCalls, 0, 'r252: 已有消费流在读时 reconcileCcUpdate 直接跳过');

  // CLI 更新中点 GUI 立即重启 → 必须拦截并弹提示
  const restartedWhileRunning = await restartGuiApp();
  assert.equal(restartedWhileRunning, false, 'r252: CLI 更新中禁止执行 restart_app');
  assert.equal(restartCalls, 0, 'r252: 未调用 invoke(restart_app)');
  assert.ok(
    confirmMsgs.some((m) => m.includes('Claude Code 正在更新中') && m.includes('claude 路径失效')),
    'r252: 拦截重启时向用户明示原因',
  );

  // 放行 CLI 更新完成帧
  serverRunning = false;
  stream.push({ type: 'done', code: 0, error: '' });
  stream.close();
  await runP;
  assert.equal(useUpdateStore.getState().ccRunning, false);
  assert.deepEqual(useUpdateStore.getState().ccResult, { ok: true, done: true });

  // CLI 更新完成后允许重启
  const restartedAfterDone = await restartGuiApp();
  assert.equal(restartedAfterDone, true, 'r252: CLI 更新完成后允许重启');
  assert.equal(restartCalls, 1, 'r252: 正常调用 invoke(restart_app)');
}

// ── 6. 断流重连、静默 EOF 对账与 finally 单飞锁释放 ──────────────────────
{
  useUpdateStore.getState().resetForTests();
  let streamCalls = 0;
  let attachCalls = 0;
  let sleepCalls = 0;
  let statusCalls = 0;
  setUpdateStoreAdapters({
    reconnectBackoffMs: 10,
    sleep: async () => { sleepCalls += 1; },
    fetch: async (url) => {
      if (url === '/api/claude-update/stream') {
        streamCalls += 1;
        if (streamCalls === 1) throw new Error('Load failed');
        // 第二轮：首流无终态帧直接 EOF，验证 !sawFinal 对账续看
        return new Response(JSON.stringify({ type: 'start', command: 'claude upgrade' }) + '\n', {
          status: 200,
          headers: { 'Content-Type': 'application/x-ndjson' },
        });
      }
      if (url === '/api/claude-update/status') {
        statusCalls += 1;
        return new Response(JSON.stringify({ status: 'running', running: true, log: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/claude-update/attach') {
        attachCalls += 1;
        return new Response(JSON.stringify({ type: 'done', code: 0, error: '' }) + '\n', {
          status: 200,
          headers: { 'Content-Type': 'application/x-ndjson' },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });

  // 场景 A：首流异常断流 → 退避后走 /attach 续看拿到 done → finally 解锁
  await doUpdateStream();
  assert.equal(streamCalls, 1);
  assert.equal(attachCalls, 1, 'r252: 异常断流后自动走 /attach 续看');
  assert.equal(sleepCalls, 1, 'r252: 重连前执行短暂退避');
  assert.equal(useUpdateStore.getState().ccRunning, false, 'r252: 重连收尾后 ccRunning 归零');
  assert.deepEqual(useUpdateStore.getState().ccResult, { ok: true, done: true });

  // 场景 B：验证单飞锁已释放，可再次发起新一轮更新，且首流静默 EOF 走 /status 对账并续看
  await doUpdateStream();
  assert.equal(streamCalls, 2, 'r252: 上一轮收尾后单飞锁释放，允许发起新一轮更新');
  assert.equal(statusCalls, 1, 'r252: 非 attach 首流无终态帧时走 /status 对账');
  assert.equal(attachCalls, 2, 'r252: 对账发现仍在运行后自动走 /attach 续看');
  assert.equal(useUpdateStore.getState().ccRunning, false);

  // 场景 C：连续断流耗尽 3 次上限后报错且释放单飞锁
  useUpdateStore.getState().resetForTests();
  let failAttempts = 0;
  setUpdateStoreAdapters({
    reconnectBackoffMs: 0,
    fetch: async () => {
      failAttempts += 1;
      throw new Error('network down');
    },
  });
  await doUpdateStream();
  assert.equal(failAttempts, 1 + UPDATE_STREAM_MAX_RECONNECT, 'r252: 首流 1 次 + 重连 3 次上限');
  assert.equal(useUpdateStore.getState().ccRunning, false, 'r252: 耗尽重连后释放运行态');
  assert.deepEqual(useUpdateStore.getState().ccResult, { ok: false, error: 'network down' });
}

// ── 7. reconcileCcUpdate 与 startCcUpdate 异步竞态与并发去重 ───────────────
{
  useUpdateStore.getState().resetForTests();
  let statusCalls = 0;
  let resolveOldStatus;
  const freshStream = makeControlledNdjsonResponse();

  setUpdateStoreAdapters({
    reconnectBackoffMs: 0,
    confirmDialog: async () => true,
    fetch: async (url) => {
      if (url === '/api/claude-update/status') {
        statusCalls += 1;
        return new Promise((resolve) => {
          resolveOldStatus = () => resolve(new Response(JSON.stringify({
            status: 'error',
            running: false,
            error: 'STALE-OLD-ERROR',
            log: ['STALE-OLD-LOG'],
          }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        });
      }
      if (url === '/api/claude-update/stream') {
        return freshStream.response;
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });

  syncPollResults({
    ccData: { currentVersion: '2.1.300', latestVersion: '9.9.9', hasUpdate: true, installed: true, method: 'native', updateCommand: 'claude upgrade', crossChannel: false },
  });

  // 并发触发两次 reconcileCcUpdate → 去重只发 1 次 /status
  const rec1 = reconcileCcUpdate();
  const rec2 = reconcileCcUpdate();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(statusCalls, 1, 'r252: 并发 reconcileCcUpdate 必须去重只发 1 次 /status');

  // 旧 /status 未返回期间，用户启动新一轮 startCcUpdate
  const runP = startCcUpdate();
  freshStream.push({ type: 'start', command: 'claude upgrade' });
  freshStream.push({ type: 'log', line: 'FRESH-LOG-LINE' });
  await new Promise((r) => setTimeout(r, 15));

  // 放行迟到的旧 /status 响应 → 绝不得覆盖新日志与新结果
  resolveOldStatus();
  await Promise.all([rec1, rec2]);
  assert.ok(useUpdateStore.getState().ccLogLines.includes('FRESH-LOG-LINE'), 'r252: 新日志保留');
  assert.ok(!useUpdateStore.getState().ccLogLines.includes('STALE-OLD-LOG'), 'r252: 迟到旧 /status 不得覆盖新日志');
  assert.equal(useUpdateStore.getState().ccResult, null, 'r252: 迟到旧 /status 不得写入旧错误');

  freshStream.push({ type: 'done', code: 0, error: '' });
  freshStream.close();
  await runP;
  assert.deepEqual(useUpdateStore.getState().ccResult, { ok: true, done: true });
}

// ── 8. restartGuiApp 服务端 /status 兜底拦截 + 后端 TOCTOU 复检 ────────────
{
  useUpdateStore.getState().resetForTests();
  let restartCalls = 0;
  let attachCalls = 0;
  const confirmMsgs = [];
  const attachStream = makeControlledNdjsonResponse();

  setUpdateStoreAdapters({
    reconnectBackoffMs: 0,
    confirmDialog: async (msg) => {
      confirmMsgs.push(msg);
      return true;
    },
    invokeTauri: async (cmd) => {
      if (cmd === 'restart_app') restartCalls += 1;
    },
    fetch: async (url) => {
      if (url === '/api/claude-update/status') {
        return new Response(JSON.stringify({ status: 'running', running: true, log: ['REMOTE-RUNNING'] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/claude-update/attach') {
        attachCalls += 1;
        return attachStream.response;
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });

  // 本地 ccRunning 为 false，但服务端 /status 显示仍在运行 → 必须拦截重启并触发对账续看
  assert.equal(useUpdateStore.getState().ccRunning, false);
  const restarted = await restartGuiApp();
  assert.equal(restarted, false, 'r252: 服务端 running=true 时必须兜底拦截 GUI 重启');
  assert.equal(restartCalls, 0, 'r252: 拦截后绝不调用 invoke(restart_app)');
  assert.ok(confirmMsgs.some((m) => m.includes('Claude Code 正在更新中')), 'r252: 弹出中文拦截提示');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(attachCalls, 1, 'r252: 兜底发现服务端在跑时触发对账续看');
  attachStream.push({ type: 'done', code: 0, error: '' });
  attachStream.close();
  await new Promise((r) => setTimeout(r, 15));

  // 后端 TOCTOU 复检源码守卫：两个路由都在异步探测后再次检查 updateTask.status === 'running'
  const vcSrc = readFileSync(join(WORKTREE, 'server/routes/version-check.js'), 'utf8');
  const verRoute = vcSrc.slice(vcSrc.indexOf("router.get('/claude-version-check'"), vcSrc.indexOf("router.post('/claude-update'"));
  const instRoute = vcSrc.slice(vcSrc.indexOf("router.get('/claude-installs'"), vcSrc.indexOf("router.put('/claude-active'"));
  assert.ok(
    verRoute.indexOf("const updatingNow = isUpdating || updateTask.status === 'running'") > verRoute.indexOf('await getClaudeVersion(claudePath)'),
    'r252: /claude-version-check 必须在异步探测后复检 updateTask.status === running（防 TOCTOU）',
  );
  assert.ok(
    instRoute.indexOf("const updatingNow = isUpdating || updateTask.status === 'running'") > instRoute.indexOf('await listClaudeInstallsAsync()'),
    'r252: /claude-installs 必须在异步扫描后复检 updateTask.status === running（防 TOCTOU）',
  );
}

// ── 9. restartGuiApp 服务端 /status 核查失败 fail-closed ──────────────────
{
  const runCase = async (fetchImpl) => {
    useUpdateStore.getState().resetForTests();
    let restartCalls = 0;
    const confirmMsgs = [];
    setUpdateStoreAdapters({
      reconnectBackoffMs: 0,
      confirmDialog: async (msg, opts) => {
        confirmMsgs.push({ msg, opts });
        return true;
      },
      invokeTauri: async (cmd) => {
        if (cmd === 'restart_app') restartCalls += 1;
      },
      fetch: fetchImpl,
    });
    const ok = await restartGuiApp();
    return { ok, restartCalls, confirmMsgs };
  };

  // HTTP 500 → 拦截不调 restart_app、弹确认提示、返回 false
  const c500 = await runCase(async (url) => {
    assert.equal(url, '/api/claude-update/status');
    return new Response(JSON.stringify({ error: 'internal error' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  assert.equal(c500.ok, false, 'REL483-6: /status 返回 HTTP 500 时不得放行重启');
  assert.equal(c500.restartCalls, 0, 'REL483-6: HTTP 500 时不调用 restart_app');
  assert.ok(
    c500.confirmMsgs.some((c) => c.msg.includes('无法确认 Claude Code 更新状态') && c.opts?.confirmText === '知道了'),
    'REL483-6: HTTP 500 时弹出明确确认提示',
  );

  // 网络错误/超时 → 拦截不调 restart_app、弹确认提示、返回 false
  const cNetErr = await runCase(async () => {
    throw new Error('The operation was aborted due to timeout');
  });
  assert.equal(cNetErr.ok, false, 'REL483-6: /status 超时或网络异常时不得放行重启');
  assert.equal(cNetErr.restartCalls, 0, 'REL483-6: 网络异常时不调用 restart_app');
  assert.ok(
    cNetErr.confirmMsgs.some((c) => c.msg.includes('无法确认 Claude Code 更新状态') && c.opts?.confirmText === '知道了'),
    'REL483-6: 网络异常时弹出明确确认提示',
  );

  // 异常响应结构（缺少布尔 running）→ 拦截不调 restart_app、返回 false
  for (const badBody of [{}, { status: 'idle' }, { running: 'false' }, null]) {
    const cBad = await runCase(async () => new Response(JSON.stringify(badBody), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    assert.equal(cBad.ok, false, `REL483-6: 异常响应体 ${JSON.stringify(badBody)} 不得放行重启`);
    assert.equal(cBad.restartCalls, 0, 'REL483-6: 异常响应体不调用 restart_app');
    assert.ok(
      cBad.confirmMsgs.some((c) => c.msg.includes('无法确认 Claude Code 更新状态')),
      'REL483-6: 异常响应体弹出确认提示',
    );
  }

  // 正常 { running: false }（标准 Response 与无 ok 字段简易 mock）→ 正常调用 restart_app 返回 true
  const cOk = await runCase(async () => new Response(JSON.stringify({ status: 'idle', running: false }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  }));
  assert.equal(cOk.ok, true, 'REL483-6: /status 返回 running:false 时允许重启');
  assert.equal(cOk.restartCalls, 1, 'REL483-6: 允许重启时调用 1 次 restart_app');
  assert.equal(cOk.confirmMsgs.length, 0, 'REL483-6: 允许重启时不弹出拦截提示');

  const cLegacyMock = await runCase(async () => ({ json: async () => ({ running: false }) }));
  assert.equal(cLegacyMock.ok, true, 'REL483-6: 兼容未设 ok 字段的简易 mock 返回 running:false');
  assert.equal(cLegacyMock.restartCalls, 1, 'REL483-6: 兼容简易 mock 正常调用 restart_app');
}

// ── 5. 后端半装期路径保护（隔离 HOME + 空 PATH 子进程实测）────────────────
async function probeBackend(mode) {
  const home = join(tmpdir(), `cgui-r252-unit-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(join(home, '.claude-gui'), { recursive: true });
  const deadPath = join(home, 'missing-claude');
  writeFileSync(join(home, '.claude-gui', 'claude-bin.json'), JSON.stringify({ path: deadPath }), 'utf8');
  const code = `
    import express from 'express';
    const vc = await import(${JSON.stringify(join(WORKTREE, 'server/routes/version-check.js'))});
    vc.updateTask.status = ${JSON.stringify(mode)};
    vc.updateTask.cmd = ${JSON.stringify(mode === 'running' ? 'npm install -g @anthropic-ai/claude-code@latest' : '')};
    const app = express();
    app.use(express.json());
    app.use('/api', vc.default);
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const base = 'http://127.0.0.1:' + server.address().port;
    try {
      const ver = await (await fetch(base + '/api/claude-version-check')).json();
      const inst = await (await fetch(base + '/api/claude-installs')).json();
      console.log(JSON.stringify({ ver, inst }));
    } finally {
      await new Promise((r) => server.close(r));
    }
  `;
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
        cwd: WORKTREE,
        env: { ...process.env, HOME: home, USERPROFILE: home, PATH: '/nonexistent-r252-unit-bin' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      child.on('error', reject);
      child.on('close', (c) => {
        if (c !== 0) return reject(new Error(`exit ${c}: ${err}`));
        resolve(JSON.parse(out.trim().split('\n').pop()));
      });
    });
  } finally {
    try { rmSync(home, { recursive: true, force: true }); } catch {}
  }
}

{
  const running = await probeBackend('running');
  assert.equal(running.ver.installed, true, 'r252: 半装期绝不报 installed:false');
  assert.equal(running.ver.updating, true, 'r252: 半装期返回 updating:true');
  assert.equal(running.ver.hasUpdate, false, 'r252: 半装期 hasUpdate:false');
  assert.ok(!String(running.ver.error || '').includes('未安装'), 'r252: 半装期不报未安装错误');
  assert.equal(running.inst.updating, true, 'r252: claude-installs 返回 updating:true');
  assert.equal(running.inst.overrideDead, false, 'r252: 半装期不误报 overrideDead');

  const idle = await probeBackend('idle');
  assert.equal(idle.ver.installed, false, 'r252: 空闲无二进制仍如实报 installed:false');
  assert.equal(idle.ver.updating, false, 'r252: 空闲返回 updating:false');
  assert.equal(idle.inst.updating, false, 'r252: 空闲 claude-installs 返回 updating:false');
  assert.equal(idle.inst.overrideDead, true, 'r252: 空闲失效 override 仍如实报 overrideDead:true');
}

// ── 10. r275: summarizeDualUpdateStatus 全 8 级真值表与 localBuild 拦截 ────
{
  assert.equal(typeof summarizeDualUpdateStatus, 'function', 'r275: 导出 summarizeDualUpdateStatus');

  // 优先级 1：双链同时下载/更新中 -> 「更新中 · 2」（不编造合并百分比）
  const p1 = summarizeDualUpdateStatus({
    guiInfo: { currentVersion: '0.2.486', hasUpdate: true, localBuild: false },
    guiAu: { status: 'downloading', percent: 60, total: 100 },
    ccRunning: true,
  }, '0.2.486');
  assert.equal(p1.priority, 1);
  assert.equal(p1.label, '更新中 · 2');
  assert.equal(p1.compactLabel, '·2');
  assert.equal(p1.percent, null, '双链同时更新不得编造合并百分比');

  // 优先级 2a：仅 GUI 下载中（有总量显示百分比，无总量显示「下载中」）
  const p2aWithTotal = summarizeDualUpdateStatus({
    guiAu: { status: 'downloading', percent: 42, total: 1024 },
  }, '0.2.486');
  assert.equal(p2aWithTotal.priority, '2a');
  assert.equal(p2aWithTotal.label, '下载 42%');
  assert.equal(p2aWithTotal.compactLabel, '42%');

  const p2aNoTotal = summarizeDualUpdateStatus({
    guiDl: { status: 'downloading', percent: 0, total: 0 },
  }, '0.2.486');
  assert.equal(p2aNoTotal.priority, '2a');
  assert.equal(p2aNoTotal.label, '下载中');

  // 优先级 2b：仅 CLI 更新中
  const p2b = summarizeDualUpdateStatus({ ccRunning: true }, '0.2.486');
  assert.equal(p2b.priority, '2b');
  assert.equal(p2b.label, '更新中');

  // 优先级 3：单链或双链同查 -> 均显「检查中」
  const p3Gui = summarizeDualUpdateStatus({ guiCheckStatus: 'checking' }, '0.2.486');
  const p3Cli = summarizeDualUpdateStatus({ ccCheckStatus: 'checking' }, '0.2.486');
  const p3Both = summarizeDualUpdateStatus({ guiCheckStatus: 'checking', ccCheckStatus: 'checking' }, '0.2.486');
  assert.equal(p3Gui.priority, 3);
  assert.equal(p3Gui.label, '检查中');
  assert.equal(p3Cli.label, '检查中');
  assert.equal(p3Both.label, '检查中');

  // 优先级 4：GUI ready + CLI 失败（未 dismiss） -> 「待处理 · 2」
  const p4 = summarizeDualUpdateStatus({
    guiAu: { status: 'ready' },
    ccResult: { ok: false, error: 'network error' },
    cornerDismissed: false,
  }, '0.2.486');
  assert.equal(p4.priority, 4);
  assert.equal(p4.label, '待处理 · 2');
  assert.equal(p4.tone, 'error');

  // 优先级 5 / 5b：任一链路失败 -> 「更新异常」；dismiss 后不再报异常
  const p5Gui = summarizeDualUpdateStatus({ guiDl: { status: 'err', message: 'boom' } }, '0.2.486');
  const p5Fallback = summarizeDualUpdateStatus({ guiAu: { status: 'fallback', message: 'sig' } }, '0.2.486');
  const p5Cli = summarizeDualUpdateStatus({ ccResult: { ok: false, error: 'exit 1' } }, '0.2.486');
  assert.equal(p5Gui.priority, 5);
  assert.equal(p5Gui.label, '更新异常');
  assert.equal(p5Fallback.label, '更新异常');
  assert.equal(p5Cli.label, '更新异常');

  const p5Dismissed = summarizeDualUpdateStatus({
    guiDl: { status: 'err', message: 'boom' },
    ccResult: { ok: false, error: 'exit 1' },
    cornerDismissed: true,
  }, '0.2.486');
  assert.equal(p5Dismissed.priority, 8);
  assert.equal(p5Dismissed.label, '0.2.486');

  // 优先级 6：仅 GUI 待重启 -> 「待重启」
  const p6 = summarizeDualUpdateStatus({ guiAu: { status: 'ready' } }, '0.2.486');
  assert.equal(p6.priority, 6);
  assert.equal(p6.label, '待重启');
  assert.equal(p6.tone, 'success');

  // 优先级 7：至少一链有更新 -> 「有更新」
  const p7Gui = summarizeDualUpdateStatus({ guiInfo: { hasUpdate: true, localBuild: false } }, '0.2.486');
  const p7Cli = summarizeDualUpdateStatus({ ccInfo: { hasUpdate: true } }, '0.2.486');
  assert.equal(p7Gui.priority, 7);
  assert.equal(p7Gui.label, '有更新');
  assert.equal(p7Cli.label, '有更新');

  // 优先级 8：空闲/最新 -> 当前版本号
  const p8 = summarizeDualUpdateStatus({ guiInfo: { currentVersion: '0.2.486', hasUpdate: false } });
  assert.equal(p8.priority, 8);
  assert.equal(p8.label, '0.2.486');
  assert.equal(p8.compactLabel, '486');

  // localBuild === true：GUI 链路不对外报公开包更新或下载失败，但不阻断独立 CLI 链路
  const localGuiOnly = summarizeDualUpdateStatus({
    guiInfo: { currentVersion: '0.2.486', hasUpdate: true, localBuild: true },
    guiDl: { status: 'err', message: 'ignored' },
    guiAu: { status: 'ready' },
    updateNotice: { gui: '9.9.9', cc: null },
  }, '0.2.486');
  assert.equal(localGuiOnly.priority, 8, 'localBuild 下 GUI 链路不对外报更新/失败/就绪');
  assert.equal(localGuiOnly.label, '0.2.486');

  const localWithCliUpdate = summarizeDualUpdateStatus({
    guiInfo: { currentVersion: '0.2.486', hasUpdate: true, localBuild: true },
    ccInfo: { hasUpdate: true },
  }, '0.2.486');
  assert.equal(localWithCliUpdate.priority, 7, 'localBuild 不影响独立 CLI 链路报告有更新');
  assert.equal(localWithCliUpdate.label, '有更新');
}

setUpdateStoreAdapters(null);
useUpdateStore.getState().resetForTests();

console.log('PASS check-r252-corner-updater');
