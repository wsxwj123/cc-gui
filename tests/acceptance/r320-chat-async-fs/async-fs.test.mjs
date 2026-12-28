// r320-chat-async-fs 黑盒验收测试（R217-3）：
// R1-R3 为复现用例（修前必红，修后全绿）；G1-G2 为相邻回归用例（修前修后均绿）。
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as safePath from '../../../server/utils/safe-path.js';
import * as chatMod from '../../../server/routes/chat.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, '..', '..', '..');
const PRELOAD = path.join(REPO, 'tests', 'unit', 'q8-helpers', 'cu-preload.mjs');
const ENTRY = path.join(REPO, 'server', 'index.js');

const FORBIDDEN = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);
const PORT_MIN = 6741;
const PORT_MAX = 6769;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function removeTempDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

async function waitFor(pred, timeoutMs, stepMs = 40) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if (pred()) return true;
    if (Date.now() >= end) return false;
    await sleep(stepMs);
  }
}

async function pickFreePort() {
  for (let p = PORT_MIN; p <= PORT_MAX; p += 1) {
    if (FORBIDDEN.has(p)) continue;
    const ok = await new Promise((resolve) => {
      const s = net.createServer();
      s.once('error', () => resolve(false));
      s.listen(p, '127.0.0.1', () => s.close(() => resolve(true)));
    });
    if (ok) return p;
  }
  throw new Error(`端口段 ${PORT_MIN}-${PORT_MAX} 无可用端口`);
}

function startBackend({ home, port }) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (k.startsWith('ANTHROPIC_') || k.startsWith('CLAUDE_CODE_')) delete env[k];
  }
  for (const k of ['CLAUDE_CONFIG_DIR', 'CGUI_ENABLE_LOCAL_ROUTES', 'CGUI_WATCHDOG', 'CGUI_TAURI', 'CGUI_OPEN_BROWSER']) {
    delete env[k];
  }
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    CU_TEST_HOME: home,
    PORT: String(port),
    HOST: '127.0.0.1',
    CGUI_DISABLE_FILE_WATCHER: '1',
    CGUI_OPEN_BROWSER: '0',
  });
  const child = spawn(process.execPath, ['--import', pathToFileURL(PRELOAD).href, ENTRY], {
    cwd: home,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const proc = { child, home, port, stdout: '', stderr: '', done: false, exit: null };
  child.stdout.on('data', (d) => { proc.stdout += d; });
  child.stderr.on('data', (d) => { proc.stderr += d; });
  child.stdout.on('error', () => {});
  child.stderr.on('error', () => {});
  proc.exited = new Promise((resolve) => {
    child.once('exit', (code, signal) => { proc.done = true; proc.exit = { code, signal }; resolve(proc.exit); });
    child.once('error', (error) => { proc.done = true; proc.exit = { code: null, signal: null, error }; resolve(proc.exit); });
  });
  proc.waitReady = async (ms = 15000) => {
    const ok = await waitFor(() => proc.stdout.includes('server READY') || proc.done, ms);
    return ok && proc.stdout.includes('server READY');
  };
  return proc;
}

async function stopBackend(proc) {
  if (!proc || proc.done) return;
  try { proc.child.kill('SIGTERM'); } catch {}
  if (await waitFor(() => proc.done, 3000)) return;
  try { proc.child.kill('SIGKILL'); } catch {}
  await waitFor(() => proc.done, 3000);
}

// R1（修前必红）：safe-path 公开导出 statWithin，慢盘超时返回 timedOut 且事件循环零阻塞，Windows UNC 直接拒不碰盘
test('R1: statWithin 面对挂起慢盘在超时内返回 timedOut 且不阻塞事件循环，Windows 网络路径零碰盘', { timeout: 10000 }, async () => {
  assert.equal(typeof safePath.statWithin, 'function', 'safe-path.js 须公开导出 statWithin');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r320-r1-'));
  const file = path.join(tmp, 'f.txt');
  fs.writeFileSync(file, 'ok');
  try {
    // 1. 正常目录与普通文件
    const dirRes = await safePath.statWithin(tmp, { timeoutMs: 300 });
    assert.ok(dirRes?.stat && dirRes.stat.isDirectory(), '合法目录应返回 isDirectory() === true');
    const fileRes = await safePath.statWithin(file, { timeoutMs: 300 });
    assert.ok(fileRes?.stat && !fileRes.stat.isDirectory(), '普通文件应返回 isDirectory() === false');

    // 2. 挂起慢盘：80ms 超时且期间定时 tick 持续推进（事件循环零阻塞）
    let ticks = 0;
    const ticker = setInterval(() => { ticks += 1; }, 15);
    const hang = () => new Promise(() => {});
    const t0 = Date.now();
    let res;
    try {
      res = await safePath.statWithin(tmp, { timeoutMs: 90, statOf: hang });
    } finally {
      clearInterval(ticker);
    }
    const elapsed = Date.now() - t0;
    assert.equal(res?.timedOut, true, `挂起慢盘应返回 timedOut: true，实际=${JSON.stringify(res)}`);
    assert.ok(elapsed < 500, `超时耗时应远小于 500ms，实际=${elapsed}ms`);
    assert.ok(ticks >= 2, `等待超时期间事件循环不得阻塞（ticks=${ticks}）`);

    // 3. Windows 网络共享路径：拒绝且绝不调用 statOf
    let touched = false;
    const uncRes = await safePath.statWithin('\\\\fileserver\\share\\proj', {
      platform: 'win32',
      timeoutMs: 200,
      statOf: async () => { touched = true; return null; },
    });
    assert.equal(touched, false, 'Windows 网络共享路径不得触碰文件系统');
    assert.ok(!uncRes?.stat, 'Windows 网络共享路径不得返回有效 stat');
  } finally {
    removeTempDir(tmp);
  }
});

// R2（修前必红）：chat.js 公开导出异步 contextHintsMatchAsync，慢盘超时返回 false 不阻塞事件循环，正常路径正确匹配
test('R2: contextHintsMatchAsync 异步限时比对，慢盘超时安全返回 false 且不阻塞事件循环', { timeout: 10000 }, async () => {
  assert.equal(typeof chatMod.contextHintsMatchAsync, 'function', 'chat.js 须公开导出 contextHintsMatchAsync');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r320-r2-'));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'r320-r2-other-'));
  try {
    const { canonical } = await safePath.canonicalCwdWithin(tmp);
    assert.ok(canonical, 'canonicalCwdWithin 应返回非空 canonical 路径');
    const meta = { projectHash: 'proj-hash-1', cwd: tmp, canonicalCwd: canonical };
    assert.equal(await chatMod.contextHintsMatchAsync({ projectHash: 'proj-hash-1', cwd: tmp }, meta), true, '一致目录应匹配');
    assert.equal(await chatMod.contextHintsMatchAsync({ projectHash: 'proj-hash-1', cwd: other }, meta), false, '不同目录应拒绝');

    let ticks = 0;
    const ticker = setInterval(() => { ticks += 1; }, 15);
    const hang = () => new Promise(() => {});
    const t0 = Date.now();
    let matched;
    try {
      matched = await chatMod.contextHintsMatchAsync(
        { projectHash: 'proj-hash-1', cwd: tmp },
        { projectHash: 'proj-hash-1', cwd: tmp },
        { timeoutMs: 90, realpathOf: hang },
      );
    } finally {
      clearInterval(ticker);
    }
    const elapsed = Date.now() - t0;
    assert.equal(matched, false, 'realpath 超时时 contextHintsMatchAsync 应安全返回 false');
    assert.ok(elapsed < 500, `超时耗时应远小于 500ms，实际=${elapsed}ms`);
    assert.ok(ticks >= 2, `等待超时期间事件循环不得阻塞（ticks=${ticks}）`);
  } finally {
    removeTempDir(tmp);
    removeTempDir(other);
  }
});

// R3（修前必红）：chat.js 公开导出 chatCompatKeyAsync，正常目录与同步 chatCompatKey 逐字一致，慢盘限时降级零阻塞
test('R3: chatCompatKeyAsync 与同步 chatCompatKey 逐字一致且在慢盘下异步限时零阻塞', { timeout: 10000 }, async () => {
  assert.equal(typeof chatMod.chatCompatKeyAsync, 'function', 'chat.js 须公开导出 chatCompatKeyAsync');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r320-r3-'));
  fs.mkdirSync(path.join(tmp, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(tmp, '.claude', 'settings.json'), '{}');
  try {
    const args = {
      workingDir: tmp,
      appendSystemPrompt: '',
      promptSuggestions: 'auto',
      globalRead: false,
      dirs: [],
      maxBudgetUsd: null,
      acw: null,
      genui: true,
    };
    const syncKey = chatMod.chatCompatKey(args);
    const asyncKey = await chatMod.chatCompatKeyAsync(args);
    assert.equal(asyncKey, syncKey, '本地正常目录下 chatCompatKeyAsync 与同步 chatCompatKey 输出须逐字一致');

    let ticks = 0;
    const ticker = setInterval(() => { ticks += 1; }, 15);
    const hang = () => new Promise(() => {});
    const t0 = Date.now();
    let degradedKey;
    try {
      degradedKey = await chatMod.chatCompatKeyAsync(args, { timeoutMs: 90, statOf: hang, realpathOf: hang });
    } finally {
      clearInterval(ticker);
    }
    const elapsed = Date.now() - t0;
    assert.equal(typeof degradedKey, 'string', '慢盘超时降级仍须返回有效 JSON 兼容键字符串');
    assert.doesNotThrow(() => JSON.parse(degradedKey), '超时降级键须为合法 JSON');
    assert.ok(elapsed < 500, `慢盘超时降级耗时应远小于 500ms，实际=${elapsed}ms`);
    assert.ok(ticks >= 2, `等待超时期间事件循环不得阻塞（ticks=${ticks}）`);
  } finally {
    removeTempDir(tmp);
  }
});

// G1 回归（修前修后均绿）：隔离后端 POST /api/chat 与 POST /api/chat/btw 对非法 cwd 错误码与并发 /api/health 契约不变
test('G1 回归: /api/chat 与 /api/chat/btw 对不存在目录、非目录文件、Windows 网络路径均维持 400 错误契约', { timeout: 25000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'r320-g1-'));
  const regularFile = path.join(home, 'not-a-dir.txt');
  fs.writeFileSync(regularFile, 'plain');
  const missingDir = path.join(home, 'does-not-exist');
  const port = await pickFreePort();
  const proc = startBackend({ home, port });
  try {
    assert.equal(await proc.waitReady(15000), true, `后端未就绪，stderr=${proc.stderr}`);
    const base = `http://127.0.0.1:${port}`;

    // Windows 实机额外覆盖 UNC 网络路径；非 Windows 平台下 R1 已通过注入 platform: 'win32' 验证 UNC 零碰盘
    const badCwds = process.platform === 'win32'
      ? [missingDir, regularFile, '\\\\fileserver\\share\\proj']
      : [missingDir, regularFile];

    // /api/chat: 不存在目录 / 普通文件 / Windows UNC（win32）
    for (const badCwd of badCwds) {
      const r = await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'hi', cwd: badCwd }),
      });
      const body = await r.json();
      assert.equal(r.status, 400, `/api/chat 无效 cwd (${badCwd}) 应返 400`);
      assert.equal(body.code, 'CHAT_INVALID_CWD');
    }

    // /api/chat/btw: 不存在目录 / 普通文件 / Windows UNC（win32）
    for (const badCwd of badCwds) {
      const r = await fetch(`${base}/api/chat/btw`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'q?', cwd: badCwd }),
      });
      assert.equal(r.status, 400, `/api/chat/btw 无效 cwd (${badCwd}) 应返 400`);
    }

    const health = await fetch(`${base}/api/health`);
    assert.equal(health.status, 200);
  } finally {
    await stopBackend(proc);
    removeTempDir(home);
  }
});

// G2 回归（修前修后均绿）：GET /api/context/:sessionId 404 契约与既有同步导出 contextHintsMatch / chatCompatKey 保持不变
test('G2 回归: /api/context/:sessionId 缺失会话返 404，既有同步导出 contextHintsMatch 与 chatCompatKey 不破坏', { timeout: 25000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'r320-g2-'));
  const port = await pickFreePort();
  const proc = startBackend({ home, port });
  try {
    assert.equal(await proc.waitReady(15000), true, `后端未就绪，stderr=${proc.stderr}`);
    const r = await fetch(`http://127.0.0.1:${port}/api/context/nonexistent-sid-12345?cwd=${encodeURIComponent(home)}`);
    assert.equal(r.status, 404);
    const body = await r.json();
    assert.equal(body.code, 'context-session-not-found');

    // 同步导出回归
    const meta = { projectHash: 'h1', cwd: home, canonicalCwd: safePath.canonicalCwd(home) };
    assert.equal(chatMod.contextHintsMatch({ projectHash: 'h1', cwd: home }, meta), true);
    const k = chatMod.chatCompatKey({ workingDir: home });
    assert.equal(typeof k, 'string');
    assert.equal(JSON.parse(k).cwd, home);
  } finally {
    await stopBackend(proc);
    removeTempDir(home);
  }
});
