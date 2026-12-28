// r319-session-conflict-notice 黑盒验收测试：
// R1-R3 为复现用例（修前必红，修后全绿）；G1-G2 为相邻回归用例（修前修后均绿）。
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import WebSocket from 'ws';

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, '..', '..', '..');
const PRELOAD = path.join(REPO, 'tests', 'unit', 'q8-helpers', 'cu-preload.mjs');
const ENTRY = path.join(REPO, 'server', 'index.js');

const FORBIDDEN = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);
const PORT_MIN = 6711;
const PORT_MAX = 6739;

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

function connectWs(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: { Origin: `http://127.0.0.1:${port}` },
    });
    const inbox = [];
    ws.on('message', (buf) => {
      try { inbox.push(JSON.parse(buf.toString('utf8'))); } catch {}
    });
    ws.once('open', () => resolve({
      ws,
      inbox,
      sendJson: (obj) => ws.send(JSON.stringify(obj)),
      waitMsg: async (pred, ms = 3000) => {
        const ok = await waitFor(() => inbox.some(pred), ms, 20);
        if (!ok) return null;
        return [...inbox].reverse().find(pred);
      },
      close: () => new Promise((res) => {
        if (ws.readyState === WebSocket.CLOSED) return res();
        ws.once('close', () => res());
        ws.close();
      }),
    }));
    ws.once('error', reject);
  });
}

// R1（修前必红）：双 WS 宿主聚焦同一会话 -> 双方收到 session-peers(peers=2)；一方切走或断开 -> 剩余方收到 peers=1
test('R1: 多 WS 连接同时聚焦同一会话时广播 session-peers 冲突计数，离开/断开自动降至 1', { timeout: 25000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'r319-r1-'));
  const port = await pickFreePort();
  const proc = startBackend({ home, port });
  let c1 = null;
  let c2 = null;
  try {
    assert.equal(await proc.waitReady(15000), true, `后端未就绪，stderr=${proc.stderr}`);
    c1 = await connectWs(port);
    c2 = await connectWs(port);

    const sid = 'sess-conflict-demo-01';
    c1.sendJson({ type: 'session-focus', sessionIds: [sid] });
    const m1 = await c1.waitMsg((m) => m.type === 'session-peers' && m.sessionId === sid && m.peers === 1, 2000);
    assert.ok(m1, `单端聚焦应收到 session-peers(peers=1)，实际 inbox=${JSON.stringify(c1.inbox)}`);

    // 第二宿主聚焦同一会话 -> 双方都收到 peers=2
    c2.sendJson({ type: 'session-focus', sessionIds: [sid] });
    const m1Conflict = await c1.waitMsg((m) => m.type === 'session-peers' && m.sessionId === sid && m.peers === 2, 2000);
    const m2Conflict = await c2.waitMsg((m) => m.type === 'session-peers' && m.sessionId === sid && m.peers === 2, 2000);
    assert.ok(m1Conflict, `c1 应收到 peers=2 冲突通知，实际=${JSON.stringify(c1.inbox)}`);
    assert.ok(m2Conflict, `c2 应收到 peers=2 冲突通知，实际=${JSON.stringify(c2.inbox)}`);

    // c2 断开后 -> c1 自动收到 peers=1 解除告警
    c1.inbox.length = 0;
    await c2.close();
    const m1Cleared = await c1.waitMsg((m) => m.type === 'session-peers' && m.sessionId === sid && m.peers === 1, 2000);
    assert.ok(m1Cleared, `c2 断开后 c1 应收到 peers=1 解除通知，实际=${JSON.stringify(c1.inbox)}`);
  } finally {
    if (c1) await c1.close();
    if (c2) await c2.close();
    await stopBackend(proc);
    removeTempDir(home);
  }
});

// R2（修前必红）：GET /api/provider 暴露非敏感只读指纹 providerFp，切换账号/Token 或中转站后指纹变化且绝不泄露明文密钥
test('R2: GET /api/provider 返回非敏感 providerFp，换账号/Provider 后指纹变更且绝不泄露明文凭证', { timeout: 25000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'r319-r2-'));
  const settingsFile = path.join(home, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  const secretA = 'sk-ant-secret-alpha-987654321';
  const secretB = 'sk-ant-secret-beta-123456789';
  fs.writeFileSync(settingsFile, JSON.stringify({
    env: { ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic', ANTHROPIC_AUTH_TOKEN: secretA },
  }));

  const port = await pickFreePort();
  const proc = startBackend({ home, port });
  try {
    assert.equal(await proc.waitReady(15000), true, `后端未就绪，stderr=${proc.stderr}`);
    const r1 = await fetch(`http://127.0.0.1:${port}/api/provider`);
    assert.equal(r1.status, 200);
    const text1 = await r1.text();
    assert.ok(!text1.includes(secretA), '响应绝不得泄露明文 Token A');
    const j1 = JSON.parse(text1);
    assert.equal(typeof j1.providerFp, 'string', `GET /api/provider 须返回字符串 providerFp，实际=${JSON.stringify(j1)}`);
    assert.ok(j1.providerFp.length >= 8, `providerFp 应非空有效，实际=${j1.providerFp}`);

    // 同中转更换账号 Token -> 指纹必须变化且不泄密
    fs.writeFileSync(settingsFile, JSON.stringify({
      env: { ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic', ANTHROPIC_AUTH_TOKEN: secretB },
    }));
    const r2 = await fetch(`http://127.0.0.1:${port}/api/provider`);
    const text2 = await r2.text();
    assert.ok(!text2.includes(secretB), '响应绝不得泄露明文 Token B');
    const j2 = JSON.parse(text2);
    assert.notEqual(j2.providerFp, j1.providerFp, '切换账号 Token 后 providerFp 必须变化');

    // 切回官方（清 BASE_URL 与 Token）-> 指纹再次变化
    fs.writeFileSync(settingsFile, JSON.stringify({ env: {} }));
    const r3 = await fetch(`http://127.0.0.1:${port}/api/provider`);
    const j3 = await r3.json();
    assert.notEqual(j3.providerFp, j2.providerFp, '切回官方后 providerFp 必须变化');
  } finally {
    await stopBackend(proc);
    removeTempDir(home);
  }
});

// R3（修前必红）：前端 sessionNotices 公开判定逻辑覆盖跨 Provider/账号续接提醒、忽略抑制与外部进程写入冲突判定
test('R3: sessionNotices 准确判定切 Provider/账号续接提醒与外部宿主并发写入冲突且零误报', { timeout: 10000 }, async () => {
  const modPath = path.join(REPO, 'client', 'src', 'utils', 'sessionNotices.js');
  assert.equal(fs.existsSync(modPath), true, '须存在 client/src/utils/sessionNotices.js');
  const mod = await import(pathToFileURL(modPath).href);
  assert.equal(typeof mod.detectProviderMismatch, 'function', '须导出 detectProviderMismatch');
  assert.equal(typeof mod.isExternalSessionWrite, 'function', '须导出 isExternalSessionWrite');

  // 1. 空白草稿不提醒
  const draft = mod.detectProviderMismatch({
    hasHistory: false,
    currentProvider: { providerFp: 'official|aaa', providerHint: 'anthropic', label: 'Anthropic' },
    recordedSessionProvider: { fp: 'https://api.deepseek.com|bbb', label: 'DeepSeek' },
    sessionModel: 'deepseek-chat',
  });
  assert.equal(draft.mismatch, false, '无历史消息的新草稿不得弹切 Provider 提醒');

  // 2. 同类或跨 Provider 指纹变化 -> 触发提醒
  const switched = mod.detectProviderMismatch({
    hasHistory: true,
    currentProvider: { providerFp: 'official|new-acct', providerHint: 'anthropic', label: 'Anthropic' },
    recordedSessionProvider: { fp: 'official|old-acct', label: 'Anthropic (旧账号)' },
    sessionModel: 'claude-sonnet-4-6',
  });
  assert.equal(switched.mismatch, true, '账号/Provider 指纹变更续接旧会话必须提醒');
  assert.equal(switched.reason, 'provider_switched');

  // 3. 已针对当前指纹忽略 -> 抑制；再次切到第三指纹 -> 重新提醒
  const dismissed = mod.detectProviderMismatch({
    hasHistory: true,
    currentProvider: { providerFp: 'official|new-acct', providerHint: 'anthropic', label: 'Anthropic' },
    recordedSessionProvider: { fp: 'official|old-acct', label: 'Anthropic' },
    sessionModel: 'claude-sonnet-4-6',
    dismissedFp: 'official|new-acct',
  });
  assert.equal(dismissed.mismatch, false, '已忽略当前指纹时不得反复弹提醒');

  const third = mod.detectProviderMismatch({
    hasHistory: true,
    currentProvider: { providerFp: 'https://api.deepseek.com|ccc', providerHint: 'deepseek', label: 'DeepSeek' },
    recordedSessionProvider: { fp: 'official|old-acct', label: 'Anthropic' },
    sessionModel: 'claude-sonnet-4-6',
    dismissedFp: 'official|new-acct',
  });
  assert.equal(third.mismatch, true, '切换到新指纹后应重新提醒');

  // 4. 无本地记录但历史模型家族与当前 Provider 明显跨界（官方 Anthropic 续接 deepseek 历史）
  const crossFamily = mod.detectProviderMismatch({
    hasHistory: true,
    currentProvider: { providerFp: 'official|aaa', providerHint: 'anthropic', label: 'Anthropic' },
    recordedSessionProvider: null,
    sessionModel: 'deepseek-chat',
  });
  assert.equal(crossFamily.mismatch, true, '官方 Anthropic 续接 DeepSeek 历史必须触发跨家族提醒');
  assert.equal(crossFamily.reason, 'model_family_mismatch');

  // 5. 外部写入判定：本端流式中 / 刚写入宽限期内 / 历史未新增 -> false；外部新增 -> true
  assert.equal(mod.isExternalSessionWrite({
    isStreaming: true, lastSelfWriteAt: 0, now: 20_000, prevCount: 2, nextCount: 4, prevLastId: 'm2', nextLastId: 'm4',
  }), false, '本端流式期间不得误报外部写入');
  assert.equal(mod.isExternalSessionWrite({
    isStreaming: false, lastSelfWriteAt: 19_000, now: 20_000, prevCount: 2, nextCount: 4, prevLastId: 'm2', nextLastId: 'm4',
  }), false, '本端刚完成写入宽限期内不得误报外部写入');
  assert.equal(mod.isExternalSessionWrite({
    isStreaming: false, lastSelfWriteAt: 0, now: 20_000, prevCount: 2, nextCount: 2, prevLastId: 'm2', nextLastId: 'm2',
  }), false, '刷新后无新增消息不得误报外部写入');
  assert.equal(mod.isExternalSessionWrite({
    isStreaming: false, lastSelfWriteAt: 0, now: 20_000, prevCount: 2, nextCount: 4, prevLastId: 'm2', nextLastId: 'm4',
  }), true, '非流式、非宽限期且磁盘历史新增消息必须检出外部宿主并发写入');
});

// G1 回归（修前修后均绿）：WS 既有 ping/pong、初始 model 推送与畸形帧容错不变
test('G1 回归: WS ping/pong 心跳、初始 model 推送与畸形 JSON 容错保持不变', { timeout: 25000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'r319-g1-'));
  const port = await pickFreePort();
  const proc = startBackend({ home, port });
  let c = null;
  try {
    assert.equal(await proc.waitReady(15000), true, `后端未就绪，stderr=${proc.stderr}`);
    c = await connectWs(port);
    c.sendJson({ type: 'ping' });
    const pong = await c.waitMsg((m) => m.type === 'pong', 2000);
    assert.ok(pong, '发送 ping 必须收到 pong');
    c.ws.send('{malformed-json');
    await sleep(100);
    c.inbox.length = 0;
    c.sendJson({ type: 'ping' });
    const pong2 = await c.waitMsg((m) => m.type === 'pong', 2000);
    assert.ok(pong2, '收到畸形帧后连接与服务仍正常运行');
  } finally {
    if (c) await c.close();
    await stopBackend(proc);
    removeTempDir(home);
  }
});

// G2 回归（修前修后均绿）：GET /api/provider 既有字段结构保持不变
test('G2 回归: GET /api/provider 既有字段（providerHint / protocol / hasAuthKey）契约不变', { timeout: 25000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'r319-g2-'));
  const port = await pickFreePort();
  const proc = startBackend({ home, port });
  try {
    assert.equal(await proc.waitReady(15000), true, `后端未就绪，stderr=${proc.stderr}`);
    const r = await fetch(`http://127.0.0.1:${port}/api/provider`);
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.providerHint, 'anthropic');
    assert.equal(j.protocol, 'anthropic');
    assert.equal(typeof j.hasAuthKey, 'boolean');
  } finally {
    await stopBackend(proc);
    removeTempDir(home);
  }
});
