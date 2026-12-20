#!/usr/bin/env node
// r252【单测】:右下角就地后台更新 store 防重、CLI 更新中拦截 GUI 重启、后端半装期路径保护。
// Run: node tests/unit/check-r252-corner-updater.mjs
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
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
  const confirmMsgs = [];
  const stream = makeControlledNdjsonResponse();

  setUpdateStoreAdapters({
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
        return new Response(JSON.stringify({ status: 'running', running: true, log: ['STEP-1'] }), {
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

setUpdateStoreAdapters(null);
useUpdateStore.getState().resetForTests();

console.log('PASS check-r252-corner-updater');
