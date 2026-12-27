#!/usr/bin/env node
// r312-auto-deny-and-proxy-nocompress 黑盒验收测试
// 1. 定时自动化任务 denyInsteadOfPrompting 默认开启、可关闭、持久化回显、非法值 400、仅对开启任务的自动化回合生效；
// 2. CLAUDE_CODE_DISABLE_RESPONSE_COMPRESSION 偏好接口读写、cleanChildEnv 注入与尊重 settings.json 显式值、
//    以及 openai-proxy / anthropic-proxy 在开启时向上游发送 Accept-Encoding: identity。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r312-acc-')));
const ISOLATED_HOME = path.join(TMP, 'home');
const TRUSTED_WS = path.join(ISOLATED_HOME, 'ws', 'proj');
fs.mkdirSync(path.join(ISOLATED_HOME, '.claude'), { recursive: true });
fs.mkdirSync(path.join(ISOLATED_HOME, '.claude-gui'), { recursive: true });
fs.mkdirSync(TRUSTED_WS, { recursive: true });
// 预置信任工作区，使 POST /api/automations 可以通过 workspaceTrustGate
fs.writeFileSync(
  path.join(ISOLATED_HOME, '.claude.json'),
  JSON.stringify({ projects: { [TRUSTED_WS]: { hasTrustDialogAccepted: true } } }, null, 2),
);
fs.writeFileSync(
  path.join(ISOLATED_HOME, '.claude', 'settings.json'),
  JSON.stringify({ env: {} }, null, 2),
);

let srvProc = null;
let baseUrl = '';

async function startHarness() {
  const script = `
    import express from 'express';
    import automationsRoutes from ${JSON.stringify(pathToFileURL(path.join(repoRoot, 'server/routes/automations.js')).href)};
    import prefsRoutes from ${JSON.stringify(pathToFileURL(path.join(repoRoot, 'server/routes/prefs.js')).href)};
    const app = express();
    app.use(express.json());
    app.use('/api', automationsRoutes);
    app.use('/api', prefsRoutes);
    const server = app.listen(0, '127.0.0.1', () => {
      console.log('READY:' + server.address().port);
    });
    process.on('SIGTERM', () => server.close(() => process.exit(0)));
  `;
  srvProc = spawn(process.execPath, ['--input-type=module', '-e', script], {
    cwd: repoRoot,
    env: { ...process.env, HOME: ISOLATED_HOME, USERPROFILE: ISOLATED_HOME },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const port = await new Promise((resolve, reject) => {
    let buf = '';
    let errBuf = '';
    const timer = setTimeout(() => reject(new Error('harness timeout: ' + errBuf)), 8000);
    srvProc.stdout.on('data', (c) => {
      buf += c.toString('utf8');
      const m = buf.match(/READY:(\d+)/);
      if (m) { clearTimeout(timer); resolve(Number(m[1])); }
    });
    srvProc.stderr.on('data', (c) => { errBuf += c.toString('utf8'); });
    srvProc.on('exit', (code) => { clearTimeout(timer); reject(new Error(`harness exit ${code}: ${errBuf}`)); });
  });
  baseUrl = `http://127.0.0.1:${port}/api`;
}

async function api(method, urlPath, body) {
  const res = await fetch(baseUrl + urlPath, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, body: json };
}

function runIsolatedNode(code, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--input-type=module', '-e', code], {
      cwd: repoRoot,
      env: {
        ...process.env,
        HOME: ISOLATED_HOME,
        USERPROFILE: ISOLATED_HOME,
        NODE_USE_ENV_PROXY: '',
        HTTP_PROXY: '',
        HTTPS_PROXY: '',
        http_proxy: '',
        https_proxy: '',
        ALL_PROXY: '',
        all_proxy: '',
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    p.stdout.on('data', (c) => { out += c.toString('utf8'); });
    p.stderr.on('data', (c) => { err += c.toString('utf8'); });
    p.on('exit', (code) => {
      if (code === 0) resolve({ out, err });
      else reject(new Error(`exit ${code}\nstdout: ${out}\nstderr: ${err}`));
    });
  });
}

test.before(async () => {
  await startHarness();
});

test.after(async () => {
  if (srvProc && srvProc.exitCode === null && srvProc.signalCode === null) {
    const exitPromise = new Promise((resolve) => {
      const timer = setTimeout(() => {
        try { srvProc.kill('SIGKILL'); } catch {}
        resolve();
      }, 2000);
      timer.unref?.();
      srvProc.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    if (!srvProc.killed) srvProc.kill('SIGTERM');
    await exitPromise;
  }
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('新行为1: 定时自动化任务 denyInsteadOfPrompting 默认开启、编辑可关、非法值 400、老数据向后默认开启', async () => {
  // 1) 创建时不传字段 → 默认 true
  const createRes = await api('POST', '/automations', {
    name: '默认拒绝弹窗测试',
    cwd: TRUSTED_WS,
    prompt: '检查状态',
    scheduleType: 'cron',
    cronExpr: '0 9 * * 1-5',
    timezone: 'Asia/Shanghai',
    enabled: false,
  });
  assert.equal(createRes.status, 201, JSON.stringify(createRes.body));
  assert.equal(createRes.body.task.denyInsteadOfPrompting, true, '新建自动化任务默认开启 denyInsteadOfPrompting');
  const taskId = createRes.body.task.id;

  // 2) 编辑页关闭 → 持久化 false
  const patchRes = await api('PATCH', `/automations/${taskId}`, { denyInsteadOfPrompting: false });
  assert.equal(patchRes.status, 200, JSON.stringify(patchRes.body));
  assert.equal(patchRes.body.task.denyInsteadOfPrompting, false);

  const listRes = await api('GET', '/automations');
  assert.equal(listRes.status, 200);
  const found = listRes.body.tasks.find((t) => t.id === taskId);
  assert.equal(found?.denyInsteadOfPrompting, false);

  // 3) 非布尔非法输入 → 400 AUTO_INVALID_INPUT
  const badRes = await api('PATCH', `/automations/${taskId}`, { denyInsteadOfPrompting: 'true' });
  assert.equal(badRes.status, 400);
  assert.equal(badRes.body?.code, 'AUTO_INVALID_INPUT');

  // 4) 模拟旧版持久化任务无此键 → 读取时自动补默认 true
  const storePath = path.join(ISOLATED_HOME, '.claude-gui', 'automations.json');
  const rawStore = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  delete rawStore.tasks[0].denyInsteadOfPrompting;
  fs.writeFileSync(storePath, JSON.stringify(rawStore, null, 2));
  const legacyList = await api('GET', '/automations');
  assert.equal(legacyList.status, 200);
  assert.equal(legacyList.body.tasks[0].denyInsteadOfPrompting, true, '存量无字段任务应默认开启');
});

test('新行为2: permissions.denyInsteadOfPrompting 仅通过自动化回合注入 --settings 临时文件，普通会话不受影响', async () => {
  const { out } = await runIsolatedNode(`
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { writeSessionSettingsLayer } from './server/routes/chat.js';
    import { executeRun, _setRunnerDepsForTest, _resetRunnerStateForTest } from './server/services/automations-runner.js';

    // 1) writeSessionSettingsLayer 合并 permissionsLayer 并支持失败闭合
    const layer = writeSessionSettingsLayer({
      acw: { autoCompactWindow: 200000 },
      permissionsLayer: { permissions: { denyInsteadOfPrompting: true } },
    });
    assert.equal(layer.error, null);
    assert.ok(layer.file);
    const parsed = JSON.parse(fs.readFileSync(layer.file, 'utf8'));
    assert.equal(parsed.autoCompactWindow, 200000);
    assert.equal(parsed.permissions?.denyInsteadOfPrompting, true);
    fs.unlinkSync(layer.file);

    // 写失败时 permissionsLayer 必须失败闭合
    const failed = writeSessionSettingsLayer(
      { permissionsLayer: { permissions: { denyInsteadOfPrompting: true } } },
      { write: () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); } },
    );
    assert.equal(failed.file, null);
    assert.ok(failed.error, 'permissionsLayer 写入失败必须返回 error 拒绝静默丢策略');

    // 2) runner 仅将任务配置透传给 internal.denyInsteadOfPrompting（开=true, 关=false）
    const captured = [];
    _setRunnerDepsForTest({
      checkWorkspacePath: async () => ({ ok: true }),
      workspaceTrustGate: async () => null,
      resolveProjectDirName: async () => ({ name: 'proj-hash' }),
      mutateRunsState: async () => null,
      mutateTasksState: async () => null,
      broadcast: () => {},
      startInternalTurn: async (_body, internal) => {
        captured.push(internal);
        return { status: 500, body: { ok: false, error: 'stop-here' } };
      },
    });
    try {
      const baseTask = {
        id: 't1', name: 'T', cwd: ${JSON.stringify(TRUSTED_WS)}, prompt: 'hi',
        permissionMode: 'default', sessionMode: 'new', executionEnv: 'local', timeoutMinutes: 1,
      };
      const baseRun = { id: 'r1', taskId: 't1', cwd: baseTask.cwd, status: 'running', phase: 'executing' };
      await executeRun({ ...baseTask, denyInsteadOfPrompting: true }, { ...baseRun, id: 'r1' }).settlePromise;
      await executeRun({ ...baseTask, denyInsteadOfPrompting: false }, { ...baseRun, id: 'r2' }).settlePromise;
    } finally {
      _setRunnerDepsForTest(null);
      _resetRunnerStateForTest();
    }
    assert.equal(captured.length, 2);
    assert.equal(captured[0].denyInsteadOfPrompting, true);
    assert.equal(captured[1].denyInsteadOfPrompting, false);
    console.log('RUNNER_OK');
  `);
  assert.match(out, /RUNNER_OK/);
});

test('新行为3: CLAUDE_CODE_DISABLE_RESPONSE_COMPRESSION 开关读写、cleanChildEnv 注入与本地代理 Accept-Encoding: identity', async () => {
  // 1) 默认关闭（与既有 /prefs/image-inline、/prefs/media-lyrics 同口径 { enabled }）
  let r = await api('GET', '/prefs/disable-response-compression');
  assert.equal(r.status, 200);
  assert.equal(r.body?.enabled, false);

  // 非布尔值拒 400
  const bad = await api('PUT', '/prefs/disable-response-compression', { enabled: '1' });
  assert.equal(bad.status, 400);

  // 2) 开启并持久化
  r = await api('PUT', '/prefs/disable-response-compression', { enabled: true });
  assert.equal(r.status, 200);
  assert.equal(r.body?.ok, true);
  assert.equal(r.body?.enabled, true);

  // 3) cleanChildEnv 校验（开启注入 =1、settings.json 显式 ='0' 时尊重用户值、关闭时不注入）
  const { out: envOut } = await runIsolatedNode(`
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import os from 'node:os';
    import path from 'node:path';
    import { cleanChildEnv } from './server/utils/child-env.js';

    const envOn = cleanChildEnv();
    assert.equal(envOn.CLAUDE_CODE_DISABLE_RESPONSE_COMPRESSION, '1', '开关开启时 cleanChildEnv 应注入 =1');

    // 用户在 settings.json 显式配置为 '0' 时尊重用户配置
    const stPath = path.join(os.homedir(), '.claude', 'settings.json');
    fs.writeFileSync(stPath, JSON.stringify({ env: { CLAUDE_CODE_DISABLE_RESPONSE_COMPRESSION: '0' } }));
    const envOverride = cleanChildEnv();
    assert.equal(envOverride.CLAUDE_CODE_DISABLE_RESPONSE_COMPRESSION, undefined, 'settings.json 显式配置时 cleanChildEnv 不覆写');
    fs.writeFileSync(stPath, JSON.stringify({ env: {} }));
    console.log('ENV_OK');
  `);
  assert.match(envOut, /ENV_OK/);

  // 4) 本地代理（openai-proxy 与 anthropic-proxy）在开关开启时向上游发 Accept-Encoding: identity
  const { out: proxyOut } = await runIsolatedNode(`
    import assert from 'node:assert/strict';
    import http from 'node:http';
    import { startOpenAIProxy, stopOpenAIProxy, setOpenAIUpstream } from './server/services/openai-proxy.js';
    import { startAnthropicProxy, stopAnthropicProxy, setAnthropicUpstream } from './server/services/anthropic-proxy.js';

    const seenHeaders = [];
    const upstream = http.createServer((req, res) => {
      seenHeaders.push({ url: req.url, ae: req.headers['accept-encoding'] || null });
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (req.url.includes('/chat/completions')) {
          res.end(JSON.stringify({
            id: 'cmpl-1', object: 'chat.completion', model: 'gpt-test',
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1 },
          }));
        } else {
          res.end(JSON.stringify({
            id: 'msg-1', type: 'message', role: 'assistant', model: 'claude-test',
            content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn',
            usage: { input_tokens: 1, output_tokens: 1 },
          }));
        }
      });
    });
    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const upPort = upstream.address().port;

    try {
      const oaPort = await startOpenAIProxy(0);
      setOpenAIUpstream({ baseURL: 'http://127.0.0.1:' + upPort, apiKey: 'k-test', model: 'gpt-test', models: ['gpt-test'] });
      const oaRes = await fetch('http://127.0.0.1:' + oaPort + '/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-test', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(oaRes.status, 200);

      const anPort = await startAnthropicProxy(0);
      setAnthropicUpstream({ baseURL: 'http://127.0.0.1:' + upPort, authToken: 'k-test' });
      const anRes = await fetch('http://127.0.0.1:' + anPort + '/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'claude-test', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(anRes.status, 200);

      assert.equal(seenHeaders.length, 2);
      assert.equal(seenHeaders[0].ae, 'identity', 'openai-proxy 开启禁用压缩后应向上游发 Accept-Encoding: identity');
      assert.equal(seenHeaders[1].ae, 'identity', 'anthropic-proxy 开启禁用压缩后应向上游发 Accept-Encoding: identity');
      console.log('PROXY_OK');
    } finally {
      await stopOpenAIProxy();
      await stopAnthropicProxy();
      await new Promise((resolve) => upstream.close(resolve));
    }
  `);
  assert.match(proxyOut, /PROXY_OK/);

  // 5) 关闭开关后 cleanChildEnv 不再注入
  r = await api('PUT', '/prefs/disable-response-compression', { enabled: false });
  assert.equal(r.status, 200);
  assert.equal(r.body?.ok, true);
  assert.equal(r.body?.enabled, false);
  const { out: offOut } = await runIsolatedNode(`
    import assert from 'node:assert/strict';
    import { cleanChildEnv } from './server/utils/child-env.js';
    assert.equal(cleanChildEnv().CLAUDE_CODE_DISABLE_RESPONSE_COMPRESSION, undefined);
    console.log('OFF_OK');
  `);
  assert.match(offOut, /OFF_OK/);
});

test('回归: bypassPermissions 二次确认与既有偏好接口读写不受影响', async () => {
  const bypassNoConfirm = await api('POST', '/automations', {
    name: '高危无确认',
    cwd: TRUSTED_WS,
    prompt: 'hi',
    scheduleType: 'cron',
    cronExpr: '0 9 * * 1-5',
    timezone: 'Asia/Shanghai',
    permissionMode: 'bypassPermissions',
  });
  assert.equal(bypassNoConfirm.status, 400);
  assert.equal(bypassNoConfirm.body?.code, 'AUTO_BYPASS_CONFIRM_REQUIRED');

  const imgInline = await api('GET', '/prefs/image-inline');
  assert.equal(imgInline.status, 200);
  assert.equal(imgInline.body?.enabled, true);
});
