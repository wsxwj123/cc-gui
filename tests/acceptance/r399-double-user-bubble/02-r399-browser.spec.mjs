import { test, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKTREE = path.resolve(HERE, '../../..');
const PROTECTED_PORTS = new Set([6677]);
const usedPorts = new Set();

function encodeProjectHash(p) {
  return String(p).replace(/[^a-zA-Z0-9-]/g, '-');
}

async function findFreePort() {
  for (let p = 6740; p <= 6990; p += 1) {
    if (PROTECTED_PORTS.has(p) || usedPorts.has(p)) continue;
    const ok = await new Promise((resolve) => {
      const s = net.createServer();
      s.once('error', () => resolve(false));
      s.listen(p, '127.0.0.1', () => s.close(() => resolve(true)));
    });
    if (ok) {
      usedPorts.add(p);
      return p;
    }
  }
  throw new Error('6740–6990 无可用空闲端口');
}

function writeJsonl(filePath, rows) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
}

function appendJsonl(filePath, row) {
  fs.appendFileSync(filePath, `${JSON.stringify(row)}\n`, 'utf8');
}

async function startIsolatedServer() {
  const baseTmp = fs.existsSync('/private/var/tmp') ? '/private/var/tmp' : fs.realpathSync(os.tmpdir());
  const runDir = fs.realpathSync(fs.mkdtempSync(path.join(baseTmp, 'cgui-r399-e2e-')));
  const home = path.join(runDir, 'home');
  const tmpDir = path.join(runDir, 'tmp');
  const wsPath = path.join(runDir, 'workspace-r399');
  fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude-gui'), { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(wsPath, { recursive: true });

  let pkgVer = '0.2.525';
  try { pkgVer = JSON.parse(fs.readFileSync(path.join(WORKTREE, 'package.json'), 'utf8')).version || pkgVer; } catch {}
  fs.writeFileSync(path.join(home, '.claude-gui', 'prefs.json'), JSON.stringify({ onboarding: { dismissed: true, completed: true }, releaseNotesSeen: pkgVer }, null, 2));
  fs.writeFileSync(path.join(home, '.claude-gui', 'permission-guide-shown.flag'), new Date().toISOString());
  fs.writeFileSync(path.join(home, '.claude-gui', 'workspace-trust.json'), JSON.stringify({ ccGui: [wsPath] }, null, 2));
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'claude-sonnet-4-6', env: { ANTHROPIC_API_KEY: 'sk-r399-test' } }, null, 2));
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, mcpServers: {}, projects: { [wsPath]: { hasTrustDialogAccepted: true } } }, null, 2));

  const projectHash = encodeProjectHash(wsPath);
  const pDir = path.join(home, '.claude', 'projects', projectHash);
  fs.mkdirSync(pDir, { recursive: true });
  fs.writeFileSync(path.join(pDir, '.cgui-meta.json'), JSON.stringify({ cwd: wsPath, addedAt: Date.now() }, null, 2));

  const sidA = crypto.randomUUID();
  const sidB = crypto.randomUUID();
  const t0 = Date.now() - 60_000;
  const baseA = { sessionId: sidA, cwd: wsPath, version: '2.1.358', userType: 'external', isSidechain: false, gitBranch: '' };
  const baseB = { sessionId: sidB, cwd: wsPath, version: '2.1.358', userType: 'external', isSidechain: false, gitBranch: '' };

  const aU0 = crypto.randomUUID();
  const aA0 = crypto.randomUUID();
  const fileA = path.join(pDir, `${sidA}.jsonl`);
  writeJsonl(fileA, [
    { ...baseA, parentUuid: null, type: 'user', isMeta: false, uuid: aU0, timestamp: new Date(t0).toISOString(), message: { role: 'user', content: 'R399_SESSION_A_TITLE' } },
    { ...baseA, parentUuid: aU0, type: 'assistant', uuid: aA0, timestamp: new Date(t0 + 1000).toISOString(), message: { id: 'msg_a0', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', stop_reason: 'end_turn', content: [{ type: 'text', text: 'R399_INIT_A_READY' }], usage: { input_tokens: 50, output_tokens: 20 } } },
    { type: 'custom-title', customTitle: 'R399_SESSION_A_TITLE', sessionId: sidA },
  ]);

  const bU0 = crypto.randomUUID();
  const bA0 = crypto.randomUUID();
  const fileB = path.join(pDir, `${sidB}.jsonl`);
  writeJsonl(fileB, [
    { ...baseB, parentUuid: null, type: 'user', isMeta: false, uuid: bU0, timestamp: new Date(t0 - 10_000).toISOString(), message: { role: 'user', content: 'R399_SESSION_B_TITLE' } },
    { ...baseB, parentUuid: bU0, type: 'assistant', uuid: bA0, timestamp: new Date(t0 - 9000).toISOString(), message: { id: 'msg_b0', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', stop_reason: 'end_turn', content: [{ type: 'text', text: 'R399_INIT_B_READY' }], usage: { input_tokens: 50, output_tokens: 20 } } },
    { type: 'custom-title', customTitle: 'R399_SESSION_B_TITLE', sessionId: sidB },
  ]);

  const port = await findFreePort();
  const oaPort = await findFreePort();
  const anPort = await findFreePort();
  const gmPort = await findFreePort();

  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(anthropic_|claude_code_|claude_config_dir|http_proxy|https_proxy|all_proxy|no_proxy|node_use_env_proxy|cgui_|ccgui_|openai_api_key|openai_proxy_port|anthropic_proxy_port|gemini_proxy_port|host|port|tunnel_hostname|tunnel_token|cu_allow_)/i.test(k)) {
      delete env[k];
    }
  }
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    TMPDIR: tmpDir,
    TEMP: tmpDir,
    TMP: tmpDir,
    PORT: String(port),
    HOST: '127.0.0.1',
    OPENAI_PROXY_PORT: String(oaPort),
    ANTHROPIC_PROXY_PORT: String(anPort),
    CGUI_GEMINI_PROXY_PORT: String(gmPort),
    CGUI_DISABLE_FILE_WATCHER: '1',
    CGUI_OPEN_BROWSER: '0',
    CGUI_NO_OPEN: '1',
    DISABLE_AUTOUPDATER: '1',
  });

  const child = spawn(process.execPath, [path.join(WORKTREE, 'server/index.js')], {
    cwd: WORKTREE,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) { ready = true; break; }
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  if (!ready) {
    try { child.kill('SIGKILL'); } catch {}
    throw new Error(`隔离 server 启动超时 (port=${port})`);
  }
  await fetch(`${base}/api/onboarding/dismiss`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'dismiss' }),
  }).catch(() => {});

  return {
    base,
    port,
    wsName: path.basename(wsPath),
    sidA,
    sidB,
    fileA,
    baseA,
    lastUuidA: aA0,
    async stop() {
      if (child.exitCode === null) {
        try { child.kill('SIGTERM'); } catch {}
        await new Promise((resolve) => {
          const t = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch {}
            resolve();
          }, 3000);
          child.once('exit', () => { clearTimeout(t); resolve(); });
        });
      }
      try { fs.rmSync(runDir, { recursive: true, force: true }); } catch {}
    },
  };
}

test('T05 端到端复现: 发送新消息后 AI 尚未回复正文或命令、磁盘已落盘末条 user 时，始终只渲染 1 个用户气泡', async ({ page }) => {
  const srv = await startIsolatedServer();
  let streamBusy = false;
  const pendingStreamReleases = [];
  let postedMsgUuid = null;
  const mockPid = 999001;

  try {
    for (const api of ['/api/version-check', '/api/claude-version-check', '/api/claude-update/status']) {
      await page.route((u) => new URL(u.toString()).pathname === api, (route) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ hasUpdate: false, localBuild: true, status: 'idle', running: false, log: [] }),
      }));
    }

    await page.route((u) => new URL(u.toString()).pathname === '/api/agents/active', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        agents: streamBusy
          ? [{ kind: 'chat-process', pid: mockPid, sessionId: srv.sidA, stoppable: true, status: 'running', turnEpoch: 1 }]
          : [],
      }),
    }));

    await page.route((u) => new URL(u.toString()).pathname === '/api/chat', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      const body = route.request().postDataJSON() || {};
      postedMsgUuid = body.messageUuid || crypto.randomUUID();
      const normalizedPrompt = String(body.prompt || '').replace(/\s+/g, ' ').trim();
      // 模拟 CLI 已将用户消息落盘为 jsonl 末条（空白归一化 / 与浏览器时钟存在 2 秒偏移），
      // 此时 AI 仍在等待响应（尚无任何 assistant/turn）
      appendJsonl(srv.fileA, {
        ...srv.baseA,
        parentUuid: srv.lastUuidA,
        type: 'user',
        isMeta: false,
        uuid: postedMsgUuid,
        timestamp: new Date(Date.now() - 2000).toISOString(),
        message: { role: 'user', content: normalizedPrompt },
      });
      streamBusy = true;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, pid: mockPid, sessionId: srv.sidA }),
      });
    });

    await page.route((u) => new URL(u.toString()).pathname === `/api/chat/${mockPid}/stream`, async (route) => {
      // 挂起 SSE 直到测试结束，模拟 AI 尚未输出任何正文或工具调用
      await new Promise((resolve) => { pendingStreamReleases.push(resolve); });
      await route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
        body: `data: ${JSON.stringify({ type: 'done', code: 0 })}\n\n`,
      }).catch(() => {});
    });

    await page.addInitScript(() => {
      try {
        localStorage.clear();
        localStorage.setItem('cgui-tour-seen', '1');
        localStorage.setItem('cgui-guide-done', '1');
        localStorage.setItem('cgui_guide_tour_done', '1');
        localStorage.setItem('cgui-onboarding-dismissed', '1');
        localStorage.setItem('cgui-env-dismissed', '1');
      } catch {}
    });

    await page.goto(`${srv.base}/`, { waitUntil: 'domcontentloaded' });
    const projRow = page.locator('[data-cgui="project-row"]').filter({ hasText: srv.wsName }).first();
    await expect(projRow).toBeVisible({ timeout: 15_000 });
    if ((await projRow.getAttribute('aria-expanded')) === 'false') {
      await projRow.click();
    }

    const rowA = page.locator('[data-cgui="session-row"]').filter({ hasText: 'R399_SESSION_A_TITLE' }).first();
    const rowB = page.locator('[data-cgui="session-row"]').filter({ hasText: 'R399_SESSION_B_TITLE' }).first();
    await expect(rowA).toBeVisible({ timeout: 15_000 });
    await rowA.click();
    await expect(page.getByText('R399_INIT_A_READY').first()).toBeVisible({ timeout: 15_000 });

    // 发送一条含连续空格的新消息（模拟文本归一化差异 + 跨端时钟偏差下的真实落盘窗口）
    const marker = 'R399_SINGLE_USER_BUBBLE_CHECK';
    const composer = page.locator('textarea').last();
    await expect(composer).toBeVisible({ timeout: 10_000 });
    await composer.fill(`${marker}   双气泡校验`);
    await composer.press('Enter');

    await expect.poll(() => postedMsgUuid, { timeout: 10_000 }).not.toBeNull();
    const userBubblesWithMarker = page.locator('[data-cgui="message-user"]').filter({ hasText: marker });
    await expect(userBubblesWithMarker).toHaveCount(1, { timeout: 10_000 });

    // 场景 A：流式等待期间在侧栏再次点击当前会话 A（同会话换对象引用不应断流或引发双气泡）
    await rowA.click();
    await page.waitForTimeout(600);
    await expect(userBubblesWithMarker, '同会话重选后用户消息气泡仍须严格为 1 个').toHaveCount(1);

    // 场景 B：切走至会话 B 再切回会话 A（拉回已含末条落盘 user 但无 AI turn 的历史）
    await rowB.click();
    await expect(page.getByText('R399_INIT_B_READY').first()).toBeVisible({ timeout: 15_000 });
    await rowA.click();
    await expect(page.getByText('R399_INIT_A_READY').first()).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(800);
    await expect(
      userBubblesWithMarker,
      'AI 尚未输出正文或调用命令、历史末条已落盘该 user 时，切回后页面上用户消息气泡必须严格为 1 个（不得渲染两次）',
    ).toHaveCount(1);

    // 场景 C：AI 随后落盘回复并结束流 → 用户气泡仍保持 1 个且回复正常可见
    appendJsonl(srv.fileA, {
      ...srv.baseA,
      parentUuid: postedMsgUuid,
      type: 'assistant',
      uuid: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      message: {
        id: 'msg_a1',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'R399_AI_REPLY_LANDED' }],
        usage: { input_tokens: 80, output_tokens: 30 },
      },
    });
    streamBusy = false;
    while (pendingStreamReleases.length) pendingStreamReleases.shift()();

    // 重新切一次或等待轮询刷新历史拉回 AI 回复
    await rowB.click();
    await expect(page.getByText('R399_INIT_B_READY').first()).toBeVisible({ timeout: 10_000 });
    await rowA.click();
    await expect(page.getByText('R399_AI_REPLY_LANDED').first()).toBeVisible({ timeout: 15_000 });
    await expect(userBubblesWithMarker, 'AI 回复落盘后用户消息气泡仍须严格为 1 个').toHaveCount(1);
  } finally {
    while (pendingStreamReleases.length) pendingStreamReleases.shift()();
    await srv.stop();
  }
});
