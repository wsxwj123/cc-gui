#!/usr/bin/env node
// r335b: 双平台系统托盘图标与退出行为彻底解耦 — 白盒单元测试与跨文件安全/ACL/跨平台静态守卫。
// 运行：node tests/unit/check-r335b-tray-and-quit.mjs
// 隔离原则：仅使用独立临时 HOME 与探测空闲的 6741–6769 端口，收尾按自记 PID 清理，绝不触碰 6677。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

import {
  SHELL_RUNTIME_ENV_KEYS,
  stripShellRuntimeEnv,
  stripHostClaudeEnv,
  cleanChildEnv,
  normalizeInstanceFingerprintPath,
  computeInstanceFingerprint,
} from '../../server/utils/child-env.js';
import {
  CLOSE_BEHAVIOR_OPTIONS,
  getCloseBehaviorHint,
  saveCloseBehavior,
  invokeQuitApp,
} from '../../client/src/utils/closeBehavior.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SERVER_ENTRY = path.join(ROOT, 'server', 'index.js');
const CU_PRELOAD_URL = new URL('./q8-helpers/cu-preload.mjs', import.meta.url).href;
const readText = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push(true);
    console.log(`  ✓ ${name}`);
  } catch (err) {
    results.push(false);
    console.error(`  ✗ ${name}\n    ${String(err?.stack || err).split('\n').slice(0, 6).join('\n    ')}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function probePortFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });
}

async function pickFreePort(start = 6741, end = 6769, exclude = new Set()) {
  for (let p = start; p <= end; p += 1) {
    if (exclude.has(p)) continue;
    if (await probePortFree(p)) return p;
  }
  throw new Error(`No free port in ${start}..${end}`);
}

async function startIsolatedServer({ homeDir, port, managedByShell }) {
  const oaPort = await pickFreePort(6756, 6769, new Set([port]));
  const anPort = await pickFreePort(6756, 6769, new Set([port, oaPort]));
  const gmPort = await pickFreePort(6756, 6769, new Set([port, oaPort, anPort]));
  const env = { ...process.env };
  delete env.CGUI_TAURI;
  delete env.CGUI_ENABLE_LOCAL_ROUTES;
  delete env.CGUI_DISABLE_FILE_WATCHER;
  env.HOME = homeDir;
  env.USERPROFILE = homeDir;
  env.CU_TEST_HOME = homeDir;
  env.PORT = String(port);
  env.HOST = '127.0.0.1';
  env.OPENAI_PROXY_PORT = String(oaPort);
  env.ANTHROPIC_PROXY_PORT = String(anPort);
  env.CGUI_GEMINI_PROXY_PORT = String(gmPort);
  env.CGUI_DISABLE_FILE_WATCHER = '1';
  env.CGUI_OPEN_BROWSER = '0';
  env.DISABLE_AUTOUPDATER = '1';
  if (managedByShell) env.CGUI_TAURI = '1';

  const child = spawn(process.execPath, ['--import', CU_PRELOAD_URL, SERVER_ENTRY], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d.toString(); });

  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`isolated server exited early (${child.exitCode}): ${stderr.slice(-400)}`);
    }
    try {
      const r = await fetch(`${baseUrl}/api/health`);
      if (r.ok) return { child, baseUrl };
    } catch {}
    await sleep(120);
  }
  child.kill('SIGKILL');
  throw new Error(`isolated server did not become healthy on ${port}: ${stderr.slice(-400)}`);
}

async function stopIsolatedServer(child) {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  await Promise.race([exited, sleep(3000)]);
  if (child.exitCode === null) {
    child.kill('SIGKILL');
    await Promise.race([exited, sleep(1500)]);
  }
}

console.log('[1. 指纹算法同构与子进程环境变量剥离]');

await check('normalizeInstanceFingerprintPath & computeInstanceFingerprint 与 Rust 规则逐字节一致（含 \\\\?\\UNC\\ 与 ÄÖÜ）', async () => {
  assert.equal(
    normalizeInstanceFingerprintPath('\\\\?\\UNC\\Server\\Share\\App\\Server\\Index.js\\', 'win32'),
    '\\\\server\\share\\app\\server\\index.js',
  );
  assert.equal(
    normalizeInstanceFingerprintPath('\\\\?\\unc\\Server\\Share\\Dir/', 'win32'),
    '\\\\server\\share\\dir',
  );
  // 非 ASCII 大写字母 ÄÖÜ 必须保持原样（纯 ASCII 小写，与 Rust to_ascii_lowercase 一致）
  const winUnicodeNorm = normalizeInstanceFingerprintPath('\\\\?\\D:\\项目\\ÄÖÜ\\Server\\Index.js', 'win32');
  assert.equal(winUnicodeNorm, 'd:\\项目\\ÄÖÜ\\server\\index.js');
  assert.equal(normalizeInstanceFingerprintPath('C:\\', 'win32'), 'c:\\');
  assert.equal(normalizeInstanceFingerprintPath('C:\\\\\\', 'win32'), 'c:\\');
  assert.equal(normalizeInstanceFingerprintPath('\\\\?\\UNC\\', 'win32'), '\\\\');

  // POSIX 保留大小写且去非根尾斜杠
  assert.equal(
    normalizeInstanceFingerprintPath('/Applications/CC-GUI.app/Contents/server/index.js/', 'darwin'),
    '/Applications/CC-GUI.app/Contents/server/index.js',
  );
  assert.equal(normalizeInstanceFingerprintPath('/', 'darwin'), '/');

  // 与 FIPS 180-4 SHA-256 前 16 位一致，且不同路径产生不同指纹
  const fp1 = computeInstanceFingerprint('\\\\?\\D:\\项目\\ÄÖÜ\\Server\\Index.js', { platform: 'win32' });
  const fp2 = computeInstanceFingerprint('d:/项目/ÄÖÜ/server/index.js/', { platform: 'win32' });
  const fp3 = computeInstanceFingerprint('e:/项目/ÄÖÜ/server/index.js', { platform: 'win32' });
  const expected = createHash('sha256')
    .update(`cgui-shell-v1:${winUnicodeNorm}`, 'utf8')
    .digest('hex')
    .slice(0, 16);
  assert.match(fp1, /^[0-9a-f]{16}$/);
  assert.equal(fp1, expected);
  assert.equal(fp1, fp2, '等价 Windows 路径（有无 \\\\?\\ 与正反斜杠）指纹必须完全一致');
  assert.notEqual(fp1, fp3, '不同安装副本路径必须产生不同指纹');
});

await check('stripShellRuntimeEnv 返回新对象、不原地修改入参且按大小写不敏感剥离 5 个壳变量', async () => {
  const input = {
    PATH: '/usr/bin',
    HOME: '/tmp/home',
    KEEP_ME: 'ok',
    CGUI_TAURI: '1',
    cgui_tauri: '1',
    Cgui_Tauri: '1',
    CGUI_ENABLE_LOCAL_ROUTES: '1',
    cgui_enable_local_routes: '1',
    CGUI_DISABLE_FILE_WATCHER: '1',
    CGUI_BUNDLED_NODE_FALLBACK: '1',
    Cgui_Bundled_Node_Fallback_Reason: 'early_exit',
    CGUI_BUNDLED_NODE_FALLBACK_REASON: 'early_exit',
  };
  const snapshot = { ...input };
  const out = stripShellRuntimeEnv(input);
  assert.notEqual(out, input, '必须返回浅拷贝新对象');
  assert.deepEqual(input, snapshot, '绝不得原地修改入参对象');
  const outLower = new Set(Object.keys(out).map((k) => k.toLowerCase()));
  for (const k of SHELL_RUNTIME_ENV_KEYS) {
    assert.equal(outLower.has(k.toLowerCase()), false, `输出不得保留壳变量或其混合大小写变体 ${k}`);
  }
  assert.equal(out.PATH, '/usr/bin');
  assert.equal(out.KEEP_ME, 'ok');

  // stripHostClaudeEnv 同样大小写不敏感剥离
  const hostCopy = { ...input };
  stripHostClaudeEnv(hostCopy);
  const hostLower = new Set(Object.keys(hostCopy).map((k) => k.toLowerCase()));
  for (const k of SHELL_RUNTIME_ENV_KEYS) {
    assert.equal(hostLower.has(k.toLowerCase()), false, `stripHostClaudeEnv 不得保留 ${k} 或其混合大小写变体`);
  }
});

await check('cleanChildEnv 在宿主带 CGUI_TAURI=1 时自动剥离壳内部变量', async () => {
  const saved = {};
  for (const k of SHELL_RUNTIME_ENV_KEYS) {
    saved[k] = process.env[k];
    process.env[k] = '1';
  }
  try {
    const out = cleanChildEnv();
    for (const k of SHELL_RUNTIME_ENV_KEYS) {
      assert.equal(k in out, false, `cleanChildEnv() 不得透传 ${k}`);
    }
  } finally {
    for (const k of SHELL_RUNTIME_ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

await check('terminal.js / mcp.js / remote-control.js / version-check.js / cli-installer.js 全部派生点已隔离壳环境变量', async () => {
  const termSrc = readText('server/routes/terminal.js');
  const mcpSrc = readText('server/routes/mcp.js');
  const rcSrc = readText('server/routes/remote-control.js');
  const vcSrc = readText('server/routes/version-check.js');
  const ciSrc = readText('server/routes/cli-installer.js');

  assert.match(termSrc, /import\s*\{[^}]*stripShellRuntimeEnv[^}]*\}\s*from\s*'\.\.\/utils\/child-env\.js'/);
  const spawnPtyBody = termSrc.slice(termSrc.indexOf('async function spawnPty('), termSrc.indexOf('function registerTerminal('));
  assert.doesNotMatch(spawnPtyBody, /\benv:\s*process\.env\b/, 'Windows PTY 不得裸传 process.env');
  assert.doesNotMatch(spawnPtyBody, /\.\.\.process\.env\b/, 'POSIX PTY 不得直接展开 process.env');
  assert.match(spawnPtyBody, /stripShellRuntimeEnv\(process\.env\)/);

  assert.match(mcpSrc, /import\s*\{[^}]*stripShellRuntimeEnv[^}]*\}\s*from\s*'\.\.\/utils\/child-env\.js'/);
  const probeBody = mcpSrc.slice(mcpSrc.indexOf('async function probeStdioStderr('), mcpSrc.indexOf('async function withProbeSettings('));
  const runClaudeBody = mcpSrc.slice(mcpSrc.indexOf('async function runClaude('), mcpSrc.indexOf('function badRequestError('));
  const listBody = mcpSrc.slice(mcpSrc.indexOf('export async function listToolsFromCfg('), mcpSrc.indexOf('function parseCommandLine('));
  const mktStart = mcpSrc.indexOf('export async function marketplaceProxyEnv(');
  const mktBody = mcpSrc.slice(mktStart, mcpSrc.indexOf('return env;', mktStart) + 12);
  assert.match(probeBody, /stripShellRuntimeEnv\(process\.env\)/, 'probeStdioStderr 须剥离壳环境变量');
  assert.match(runClaudeBody, /stripShellRuntimeEnv\(/, 'runClaude 须经 stripShellRuntimeEnv 过滤');
  assert.match(listBody, /stripShellRuntimeEnv\(process\.env\)/, 'listToolsFromCfg 须剥离壳环境变量');
  assert.match(mktBody, /const\s+env\s*=\s*stripShellRuntimeEnv\(baseEnv\)/, 'marketplaceProxyEnv 须基于 stripShellRuntimeEnv(baseEnv)');
  assert.doesNotMatch(probeBody, /\.\.\.process\.env\b/);
  assert.doesNotMatch(listBody, /\.\.\.process\.env\b/);
  assert.doesNotMatch(mktBody, /const\s+env\s*=\s*\{\s*\.\.\.baseEnv\s*\}/);

  // codex-quota.js: spawn app-server 须显式传入 stripShellRuntimeEnv(process.env)
  const codexSrc = readText('server/services/codex-quota.js');
  assert.match(codexSrc, /import\s*\{[^}]*stripShellRuntimeEnv[^}]*\}\s*from\s*'\.\.\/utils\/child-env\.js'/);
  assert.match(codexSrc, /env:\s*stripShellRuntimeEnv\(process\.env\)/);

  // remote-control.js: rcEnv 须经 stripShellRuntimeEnv(process.env) 构造
  assert.match(rcSrc, /import\s*\{[^}]*stripShellRuntimeEnv[^}]*\}\s*from\s*'\.\.\/utils\/child-env\.js'/);
  assert.match(rcSrc, /const\s+rcEnv\s*=\s*stripShellRuntimeEnv\(process\.env\)/);
  assert.doesNotMatch(rcSrc, /const\s+rcEnv\s*=\s*\{\s*\.\.\.process\.env\s*\}/);

  // version-check.js: withoutProxyEnv 须基于 stripShellRuntimeEnv(baseEnv) 收口，
  // 且 POST /api/claude-update/stream 的主路径 env 须经 stripShellRuntimeEnv(process.env) 构造
  assert.match(vcSrc, /import\s*\{[^}]*stripShellRuntimeEnv[^}]*\}\s*from\s*'\.\.\/utils\/child-env\.js'/);
  const wpBody = vcSrc.slice(vcSrc.indexOf('export function withoutProxyEnv('), vcSrc.indexOf('function launchInTerminal('));
  assert.match(wpBody, /const\s+env\s*=\s*stripShellRuntimeEnv\(baseEnv\)/);
  const streamStart = vcSrc.indexOf("router.post('/claude-update/stream'");
  assert.ok(streamStart > 0, 'version-check.js 须包含 /claude-update/stream 路由');
  const streamBody = vcSrc.slice(streamStart, vcSrc.indexOf('updateTask.cmd = cmd;', streamStart));
  assert.match(streamBody, /let\s+env\s*=\s*stripShellRuntimeEnv\(process\.env\)/, '/claude-update/stream 须走 stripShellRuntimeEnv(process.env)');
  assert.doesNotMatch(streamBody, /let\s+env\s*=\s*\{\s*\.\.\.process\.env\s*\}/, '/claude-update/stream 不得再裸拷 process.env');

  // cli-installer.js: spawnOfficialLoginTerminal 须走 withoutProxyEnv()（自动获得壳变量剥离）
  const loginBody = ciSrc.slice(ciSrc.indexOf('function spawnOfficialLoginTerminal('), ciSrc.indexOf("router.post('/onboarding/launch-official-login'"));
  assert.match(loginBody, /const\s+env\s*=\s*withoutProxyEnv\(\)/);
});

console.log('[2. 隔离后端实测 /api/health 与 /api/prefs/close-behavior]');

const tmpHome = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'cgui-r335b-unit-'));
let srvA = null;
let srvB = null;
try {
  const portA = await pickFreePort(6741, 6755);
  srvA = await startIsolatedServer({ homeDir: tmpHome, port: portA, managedByShell: false });
  const expectedFp = computeInstanceFingerprint(SERVER_ENTRY, {
    platform: process.platform,
    resolveRealpath: true,
  });

  await check('外部启动后端 /api/health 返回 managedByShell=false 及 16 位合法 instanceFingerprint', async () => {
    const r = await fetch(`${srvA.baseUrl}/api/health`);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.ok, true);
    assert.equal(body.app, 'claude-gui');
    assert.equal(body.managedByShell, false);
    assert.match(body.instanceFingerprint, /^[0-9a-f]{16}$/);
    assert.equal(body.instanceFingerprint, expectedFp);
    assert.equal(body.instanceFingerprint.includes(os.userInfo().username), false);
    assert.equal(body.instanceFingerprint.includes('/'), false);
  });

  const cguiDir = path.join(tmpHome, '.claude-gui');
  const cbPath = path.join(cguiDir, 'close-behavior.json');

  await check('GET /api/prefs/close-behavior 缺文件回 ask 且带 no-store/Pragma 头', async () => {
    const r = await fetch(`${srvA.baseUrl}/api/prefs/close-behavior`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('cache-control') || '', /no-store/i);
    assert.match(r.headers.get('pragma') || '', /no-cache/i);
    assert.deepEqual(await r.json(), { behavior: 'ask' });
  });

  await check('GET /api/prefs/close-behavior 正确解析 UTF-8 BOM 并对非对象/坏 JSON 安全回 ask 且不改写原文件', async () => {
    fs.mkdirSync(cguiDir, { recursive: true });
    fs.writeFileSync(cbPath, '\uFEFF{\n  "behavior": "minimize"\n}\n', 'utf8');
    let r = await fetch(`${srvA.baseUrl}/api/prefs/close-behavior`);
    assert.deepEqual(await r.json(), { behavior: 'minimize' });

    for (const bad of ['["minimize"]', '"quit"', '123', '{broken', '{"behavior":"hide"}', '']) {
      fs.writeFileSync(cbPath, bad, 'utf8');
      r = await fetch(`${srvA.baseUrl}/api/prefs/close-behavior`);
      assert.equal(r.status, 200);
      assert.deepEqual(await r.json(), { behavior: 'ask' }, `bad content ${JSON.stringify(bad)} -> ask`);
      assert.equal(fs.readFileSync(cbPath, 'utf8'), bad, 'GET 绝不得改写原文件');
    }
  });

  await check('PUT /api/prefs/close-behavior 自动建父目录、拒绝非法值不覆写、并发 5 连写串行落盘无 .tmp 残留', async () => {
    fs.rmSync(cguiDir, { recursive: true, force: true });
    const putOk = await fetch(`${srvA.baseUrl}/api/prefs/close-behavior`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ behavior: 'quit' }),
    });
    assert.equal(putOk.status, 200);
    assert.deepEqual(await putOk.json(), { ok: true, behavior: 'quit' });
    assert.equal(JSON.parse(fs.readFileSync(cbPath, 'utf8')).behavior, 'quit');

    // 非法值 400 且不覆写既有 quit
    for (const badBody of [{}, { behavior: '' }, { behavior: 'hide' }, { behavior: 'QUIT' }, { behavior: 1 }]) {
      const rBad = await fetch(`${srvA.baseUrl}/api/prefs/close-behavior`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(badBody),
      });
      assert.equal(rBad.status, 400);
      const j = await rBad.json();
      assert.ok(typeof j.error === 'string' && j.error.length > 0);
      assert.equal(JSON.parse(fs.readFileSync(cbPath, 'utf8')).behavior, 'quit');
    }

    // 并发 5 连写
    const seq = ['ask', 'minimize', 'quit', 'ask', 'minimize'];
    const resList = await Promise.all(seq.map((behavior) => fetch(`${srvA.baseUrl}/api/prefs/close-behavior`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ behavior }),
    })));
    for (const res of resList) assert.equal(res.status, 200);
    const saved = JSON.parse(fs.readFileSync(cbPath, 'utf8'));
    assert.ok(['ask', 'minimize', 'quit'].includes(saved.behavior));
    const files = fs.readdirSync(cguiDir);
    assert.equal(files.some((f) => f.endsWith('.tmp')), false, `不应残留临时文件: ${files.join(', ')}`);
  });

  await stopIsolatedServer(srvA.child);
  srvA = null;

  const portB = await pickFreePort(6741, 6755);
  srvB = await startIsolatedServer({ homeDir: tmpHome, port: portB, managedByShell: true });
  await check('CGUI_TAURI=1 启动后端 /api/health 返回 managedByShell=true 且与同副本指纹完全一致', async () => {
    const r = await fetch(`${srvB.baseUrl}/api/health`);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.managedByShell, true);
    assert.equal(body.instanceFingerprint, expectedFp);
  });

  await check('带 r250 窗口凭证连 CGUI_TAURI=1 托管后端内置终端，终端 PTY 不继承 CGUI_TAURI', async () => {
    const tokenPath = path.join(tmpHome, '.claude-gui', 'cu-runtime', 'panel-token');
    const panelToken = fs.readFileSync(tokenPath, 'utf8').trim();
    assert.match(panelToken, /^[0-9a-f]{64}$/, '托管后端应生成 64 位窗口凭证');

    const ws = new WebSocket(`ws://127.0.0.1:${portB}/ws`, {
      headers: { 'x-cgui-grant-token': panelToken },
    });
    const msgs = [];
    let closed = false;
    try {
      await new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
        ws.once('unexpected-response', (_req, res) => reject(new Error(`unexpected WS ${res.statusCode}`)));
      });
      const tid = `r335b-unit-pty-${Date.now()}`;
      const waitMsg = (pred, timeoutMs = 8000) => new Promise((resolve, reject) => {
        const hit = msgs.findIndex(pred);
        if (hit >= 0) return resolve(msgs.splice(hit, 1)[0]);
        const timer = setTimeout(() => reject(new Error('WS message timeout')), timeoutMs);
        const onMsg = (raw) => {
          let m;
          try { m = JSON.parse(raw.toString('utf8')); } catch { return; }
          if (pred(m)) {
            clearTimeout(timer);
            ws.off('message', onMsg);
            resolve(m);
          } else {
            msgs.push(m);
          }
        };
        ws.on('message', onMsg);
      });

      ws.send(JSON.stringify({ type: 'term-open', id: tid, cols: 80, rows: 24, cwd: tmpHome }));
      const opened = await waitMsg((m) => m.type === 'term-opened' && m.id === tid);
      assert.ok(opened.generation);

      const probeFile = path.join(tmpHome, 'pty-env-probe.txt');
      ws.send(JSON.stringify({
        type: 'term-in',
        id: tid,
        generation: opened.generation,
        data: `printf "TAURI=%s\\n" "\${CGUI_TAURI:-UNSET}" > ${JSON.stringify(probeFile)}\n`,
      }));
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline && !fs.existsSync(probeFile)) {
        await sleep(100);
      }
      assert.equal(fs.existsSync(probeFile), true, '内置终端应写出环境探测文件');
      const content = fs.readFileSync(probeFile, 'utf8').trim();
      assert.equal(content, 'TAURI=UNSET', `内置终端 PTY 绝不得继承 CGUI_TAURI，实际: ${content}`);
      ws.send(JSON.stringify({ type: 'term-close', id: tid, generation: opened.generation }));
    } finally {
      if (!closed) {
        closed = true;
        try { ws.terminate(); } catch {}
      }
    }
  });
} finally {
  await stopIsolatedServer(srvA?.child);
  await stopIsolatedServer(srvB?.child);
  fs.rmSync(tmpHome, { recursive: true, force: true });
}

console.log('[3. 前端纯逻辑 client/src/utils/closeBehavior.js]');

await check('CLOSE_BEHAVIOR_OPTIONS 与按平台说明文案准确区分', async () => {
  assert.deepEqual(CLOSE_BEHAVIOR_OPTIONS, [
    ['ask', '每次询问'],
    ['minimize', '最小化到托盘'],
    ['quit', '完全退出'],
  ]);
  const macHint = getCloseBehaviorHint(true);
  assert.match(macHint, /顶部菜单栏图标/);
  assert.match(macHint, /Dock/);
  assert.match(macHint, /⌘Q/);
  assert.match(macHint, /后台服务/);

  const winHint = getCloseBehaviorHint(false);
  assert.match(winHint, /系统托盘图标/);
  assert.match(winHint, /完全退出 CC-GUI/);
  assert.match(winHint, /任务栏/);
  assert.match(winHint, /后台服务/);
});

await check('saveCloseBehavior 正常返回与 403/500/网络异常/非法枚举均抛错不吞错', async () => {
  const saved = await saveCloseBehavior('minimize', async (url, init) => {
    assert.equal(url, '/api/prefs/close-behavior');
    assert.equal(init.method, 'PUT');
    return { ok: true, status: 200, json: async () => ({ ok: true, behavior: 'minimize' }) };
  });
  assert.equal(saved, 'minimize');

  await assert.rejects(
    () => saveCloseBehavior('quit', async () => ({
      ok: false,
      status: 403,
      json: async () => ({ code: 'TUNNEL_SCOPE_RESTRICTED', error: '权限不足' }),
    })),
    (err) => err.status === 403 && err.code === 'TUNNEL_SCOPE_RESTRICTED' && /权限不足/.test(err.message),
  );
  await assert.rejects(
    () => saveCloseBehavior('quit', async () => ({ ok: false, status: 500, json: async () => ({}) })),
    /500/,
  );
  await assert.rejects(
    () => saveCloseBehavior('quit', async () => { throw new Error('network down'); }),
    /network down/,
  );
  await assert.rejects(() => saveCloseBehavior('hide'), /ask/);
});

await check('invokeQuitApp 非桌面环境拒绝，桌面环境精确调用 1 次 quit_app', async () => {
  await assert.rejects(
    () => invokeQuitApp({ isTauriImpl: () => false }),
    /桌面客户端/,
  );
  const calls = [];
  await invokeQuitApp({
    isTauriImpl: () => true,
    invokeImpl: async (cmd) => { calls.push(cmd); },
  });
  assert.deepEqual(calls, ['quit_app']);
});

console.log('[4. 跨文件静态接线、ACL 权限与跨平台守卫]');

await check('Cargo.toml / build.rs / capabilities/app-hotkey.json / autogenerated/quit_app.toml 四处严格一致', async () => {
  const cargoToml = readText('src-tauri/Cargo.toml');
  assert.match(cargoToml, /tauri\s*=\s*\{[^}]*"tray-icon"[^}]*\}/, 'Cargo.toml 须启用 tray-icon');
  assert.doesNotMatch(cargoToml, /image-png|image-ico/, 'Cargo.toml 严禁启用 image-png / image-ico');

  const buildRs = readText('src-tauri/build.rs');
  assert.match(buildRs, /"quit_app"/, 'build.rs AppManifest 须声明 quit_app');

  const permPath = path.join(ROOT, 'src-tauri/permissions/autogenerated/quit_app.toml');
  assert.equal(fs.existsSync(permPath), true, 'src-tauri/permissions/autogenerated/quit_app.toml 必须存在');
  const permToml = readText('src-tauri/permissions/autogenerated/quit_app.toml');
  assert.match(permToml, /identifier\s*=\s*"allow-quit-app"/);
  assert.match(permToml, /commands\.allow\s*=\s*\[\s*"quit_app"\s*\]/);

  const cap = JSON.parse(readText('src-tauri/capabilities/app-hotkey.json'));
  assert.deepEqual(cap.windows, ['main'], 'ACL 窗口作用域必须仅限 ["main"]');
  assert.ok(cap.permissions.includes('allow-quit-app'), 'permissions 必须包含 allow-quit-app');
  const expectedUrls = Array.from({ length: 11 }, (_, i) => `http://127.0.0.1:${6677 + i}`);
  assert.deepEqual(cap.remote?.urls, expectedUrls, 'remote.urls 必须严格锁定 127.0.0.1:6677..=6687');
});

await check('Rust lib.rs 与 tray.rs 的纵深校验、单锁收口、macOS cfg 门控与 Windows 零 cmd.exe 守卫', async () => {
  const libRs = readText('src-tauri/src/lib.rs');
  const trayRs = readText('src-tauri/src/tray.rs');

  // quit_app 入口纵深校验 window.label() != "main"
  const quitFnIdx = libRs.indexOf('fn quit_app(');
  assert.ok(quitFnIdx > 0, 'lib.rs 须定义 quit_app 命令');
  const quitFnBody = libRs.slice(quitFnIdx, libRs.indexOf('\n}\n', quitFnIdx) + 3);
  assert.match(quitFnBody, /window\.label\(\)\s*!=\s*"main"/, 'quit_app 必须校验 window.label() == "main"');

  // on_window_event 首行限定 window.label() != "main" 且移除 Destroyed 后端清理
  const winEvtIdx = libRs.indexOf('.on_window_event(|window, event|');
  assert.ok(winEvtIdx > 0);
  const winEvtBody = libRs.slice(winEvtIdx, libRs.indexOf('.build(tauri::generate_context!())', winEvtIdx));
  assert.match(winEvtBody.slice(0, 260), /if\s+window\.label\(\)\s*!=\s*"main"\s*\{\s*return;\s*\}/);
  assert.doesNotMatch(winEvtBody, /WindowEvent::Destroyed/, 'Destroyed 中不得再做冗余后端清理');

  // 单锁 ManagedBackend，移除旧 Backend / BackendPort 双锁
  assert.match(libRs, /struct\s+ManagedBackend\(/);
  assert.doesNotMatch(libRs, /struct\s+Backend\(/);
  assert.doesNotMatch(libRs, /struct\s+BackendPort\(/);

  // RunEvent::Reopen 必须在 #[cfg(target_os = "macos")] 门控下
  assert.match(libRs, /#\[cfg\(target_os = "macos"\)\]\s*\n\s*tauri::RunEvent::Reopen/);
  assert.match(libRs, /tauri::RunEvent::ExitRequested/);

  // kill_port_tree 零 cmd.exe 拼接、使用 netstat -ano（同时覆盖 IPv4/IPv6）并检查退出码
  const kptIdx = libRs.indexOf('fn kill_port_tree(');
  assert.ok(kptIdx > 0);
  const kptBody = libRs.slice(kptIdx, libRs.indexOf('\n}\n', kptIdx) + 3);
  assert.doesNotMatch(kptBody, /Command::new\("cmd"\)/, 'kill_port_tree 禁止经 cmd.exe 拼接执行');
  assert.match(kptBody, /windows_system32_exe\("netstat\.exe"\)/);
  assert.match(kptBody, /\.args\(\["-ano"\]\)/, 'netstat.exe 须传 ["-ano"] 同时覆盖 IPv4 与 IPv6');
  assert.match(kptBody, /!out\.status\.success\(\)/, 'netstat.exe 非零退出须记日志并跳过');
  assert.match(kptBody, /windows_system32_exe\("taskkill\.exe"\)/);

  // tray.rs: icon_as_template(false)、显式 drop(tray)、macOS app.hide/app.show 门控
  assert.match(trayRs, /\.icon_as_template\(false\)/);
  assert.match(trayRs, /app\.remove_tray_by_id\(TRAY_ID\)[\s\S]*?drop\(tray\)/);
  assert.match(trayRs, /#\[cfg\(target_os = "macos"\)\][\s\S]{0,120}\.hide\(\)/);
  assert.match(trayRs, /#\[cfg\(target_os = "macos"\)\][\s\S]{0,80}app\.show\(\)/);
});

const failed = results.filter((ok) => !ok).length;
console.log(`\ncheck-r335b-tray-and-quit: ${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
