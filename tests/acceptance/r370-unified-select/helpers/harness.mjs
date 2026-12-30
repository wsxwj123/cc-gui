// r370-unified-select 纯黑盒验收脚手架（零内部模块导入，端口硬隔离 6730–6739）
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect } from '@playwright/test';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SUITE_DIR = path.resolve(__dirname, '..');
export const WORKTREE = path.resolve(SUITE_DIR, '..', '..', '..');
export const SERVER_ENTRY = path.join(WORKTREE, 'server', 'index.js');

export const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799]);
export const PORT_MIN = 6730;
export const PORT_MAX = 6739;

export const MOD_KEY = process.platform === 'darwin' ? 'Meta' : 'Control';

const allocatedPorts = new Set();
const activeChildPids = new Set();

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const newUuid = () => crypto.randomUUID();
export const encodeProjectHash = (dirPath) => {
  let real = dirPath;
  try { real = fs.realpathSync(dirPath); } catch { /* ignore */ }
  return real.replace(/[^a-zA-Z0-9-]/g, '-');
};

process.on('exit', () => {
  for (const pid of activeChildPids) {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ }
    try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
  }
});

export async function findFreePort(host = '127.0.0.1') {
  const candidates = [];
  for (let p = PORT_MIN; p <= PORT_MAX; p += 1) {
    if (!PROTECTED_PORTS.has(p) && !allocatedPorts.has(p)) candidates.push(p);
  }
  const start = candidates.length ? Math.floor(Math.random() * candidates.length) : 0;
  for (let i = 0; i < candidates.length; i += 1) {
    const port = candidates[(start + i) % candidates.length];
    const ok = await new Promise((resolve) => {
      const s = net.createServer();
      s.once('error', () => resolve(false));
      s.listen(port, host, () => s.close(() => resolve(true)));
    });
    if (ok) {
      allocatedPorts.add(port);
      return port;
    }
  }
  throw new Error(`独占端口段 ${PORT_MIN}–${PORT_MAX} 无可用空闲端口`);
}

export function releasePort(port) {
  allocatedPorts.delete(Number(port));
}

async function waitFor(fn, timeoutMs = 20_000, stepMs = 80) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await Promise.resolve().then(() => fn()).catch(() => null);
    if (v) return v;
    if (Date.now() >= deadline) return null;
    await sleep(stepMs);
  }
}

function recordPid(name, pid) {
  if (!pid) return;
  activeChildPids.add(pid);
  const pf = process.env.R370_PIDFILE;
  if (pf) {
    try { fs.appendFileSync(pf, `${name} ${pid}\n`); } catch { /* ignore */ }
  }
}

export async function startIsolatedServer({ tag = 'srv', prefs = {}, settings = {} } = {}) {
  const baseTmp = fs.existsSync('/private/var/tmp') ? '/private/var/tmp' : fs.realpathSync(os.tmpdir());
  const runDir = fs.realpathSync(fs.mkdtempSync(path.join(baseTmp, `cgui-r370-${tag}-`)));
  const home = path.join(runDir, 'home');
  const tmpDir = path.join(runDir, 'tmp');
  const wsRoot = path.join(home, 'workspaces');
  fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude-gui'), { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(wsRoot, { recursive: true });

  let ver = '0.0.0';
  try { ver = JSON.parse(fs.readFileSync(path.join(WORKTREE, 'package.json'), 'utf8')).version || ver; } catch { /* ignore */ }
  fs.writeFileSync(
    path.join(home, '.claude-gui', 'prefs.json'),
    `${JSON.stringify({ releaseNotesSeen: ver, ...prefs }, null, 2)}\n`,
  );
  fs.writeFileSync(path.join(home, '.claude-gui', 'permission-guide-shown.flag'), `${new Date().toISOString()}\n`);
  fs.writeFileSync(
    path.join(home, '.claude', 'settings.json'),
    `${JSON.stringify({ model: 'claude-sonnet-4-6', env: {}, ...settings }, null, 2)}\n`,
  );
  const claudeJsonFile = path.join(home, '.claude.json');
  fs.writeFileSync(claudeJsonFile, `${JSON.stringify({ hasCompletedOnboarding: true, mcpServers: {}, projects: {} }, null, 2)}\n`);

  const port = await findFreePort();
  const oaPort = await findFreePort();
  const anPort = await findFreePort();
  const gmPort = await findFreePort();
  const logPath = path.join(runDir, `server-${port}.log`);
  const logFd = fs.openSync(logPath, 'a');

  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(anthropic_|claude_code_|claude_config_dir|http_proxy|https_proxy|all_proxy|no_proxy|node_use_env_proxy|cgui_|ccgui_|openai_api_key|openai_proxy_port|anthropic_proxy_port|gemini_proxy_port|host|port|tunnel_hostname|tunnel_token)/i.test(k)) {
      delete env[k];
    }
  }
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    CU_TEST_HOME: home,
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
    NO_PROXY: '127.0.0.1,localhost,::1',
    no_proxy: '127.0.0.1,localhost,::1',
  });

  const child = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: WORKTREE,
    env,
    stdio: ['ignore', logFd, logFd],
    detached: process.platform !== 'win32',
  });
  recordPid(`server-${tag}`, child.pid);
  const base = `http://127.0.0.1:${port}`;

  const ready = await waitFor(async () => {
    if (child.exitCode !== null) return null;
    const r = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1500) });
    return r.ok ? true : null;
  }, 25_000, 120);

  if (!ready) {
    let logTail = '';
    try { logTail = fs.readFileSync(logPath, 'utf8').slice(-1500); } catch { /* ignore */ }
    throw new Error(`隔离后端启动失败 (port=${port}, exit=${child?.exitCode}):\n${logTail}`);
  }

  await fetch(`${base}/api/onboarding/dismiss`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'dismiss' }),
    signal: AbortSignal.timeout(3000),
  }).catch(() => {});

  const createWorkspace = (dirName = 'demo-ws') => {
    const cwd = path.join(wsRoot, dirName);
    fs.mkdirSync(cwd, { recursive: true });
    const real = fs.realpathSync(cwd);
    const hash = encodeProjectHash(real);
    const pDir = path.join(home, '.claude', 'projects', hash);
    fs.mkdirSync(pDir, { recursive: true });
    fs.writeFileSync(path.join(pDir, '.cgui-meta.json'), `${JSON.stringify({ cwd: real, addedAt: Date.now() })}\n`);
    const cj = JSON.parse(fs.readFileSync(claudeJsonFile, 'utf8'));
    cj.projects = cj.projects || {};
    cj.projects[real] = { ...(cj.projects[real] || {}), hasTrustDialogAccepted: true };
    fs.writeFileSync(claudeJsonFile, `${JSON.stringify(cj, null, 2)}\n`);
    const trustFile = path.join(home, '.claude-gui', 'workspace-trust.json');
    let tObj = {};
    try { tObj = JSON.parse(fs.readFileSync(trustFile, 'utf8')) || {}; } catch { /* ignore */ }
    if (!Array.isArray(tObj.ccGui)) tObj.ccGui = [];
    if (!tObj.ccGui.includes(real)) tObj.ccGui.push(real);
    fs.writeFileSync(trustFile, `${JSON.stringify(tObj, null, 2)}\n`);
    return { cwd: real, hash, pDir, name: path.basename(real) };
  };

  const writeSession = (ws, { title = 'r370 下拉测试会话', userText = 'hello r370', assistantText = 'ok r370' } = {}) => {
    const sid = newUuid();
    const uUuid = newUuid();
    const aUuid = newUuid();
    const ts1 = new Date(Date.now() - 20_000).toISOString();
    const ts2 = new Date(Date.now() - 10_000).toISOString();
    const baseMeta = { sessionId: sid, cwd: ws.cwd, version: '2.1.358', userType: 'external', isSidechain: false, gitBranch: 'main' };
    const lines = [
      {
        ...baseMeta,
        type: 'user',
        uuid: uUuid,
        parentUuid: null,
        timestamp: ts1,
        message: { role: 'user', content: userText },
      },
      {
        ...baseMeta,
        type: 'assistant',
        uuid: aUuid,
        parentUuid: uUuid,
        timestamp: ts2,
        message: {
          id: `msg_${aUuid.slice(0, 8)}`,
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: assistantText }],
          usage: { input_tokens: 100, output_tokens: 20 },
        },
      },
      { type: 'custom-title', customTitle: title, sessionId: sid },
    ];
    fs.writeFileSync(path.join(ws.pDir, `${sid}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
    const idxPath = path.join(home, '.claude-gui', 'session-titles.json');
    let titles = {};
    try { titles = JSON.parse(fs.readFileSync(idxPath, 'utf8')) || {}; } catch { /* ignore */ }
    titles[sid] = title;
    fs.writeFileSync(idxPath, `${JSON.stringify(titles, null, 2)}\n`);
    return { sid, title, ws };
  };

  const stop = async () => {
    try { fs.closeSync(logFd); } catch { /* ignore */ }
    if (child.exitCode === null) {
      try { process.kill(-child.pid, 'SIGTERM'); } catch { /* ignore */ }
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      const exited = await waitFor(() => child.exitCode !== null, 3_000, 50);
      if (!exited) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* ignore */ }
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
    }
    activeChildPids.delete(child.pid);
    releasePort(port);
    releasePort(oaPort);
    releasePort(anPort);
    releasePort(gmPort);
    try { fs.rmSync(runDir, { recursive: true, force: true }); } catch { /* ignore */ }
  };

  return { base, port, home, runDir, wsRoot, createWorkspace, writeSession, stop };
}

export async function bootApp(page, base) {
  await page.addInitScript(() => {
    try {
      localStorage.setItem('cgui-tour-seen', '1');
      localStorage.setItem('cgui-guide-done', '1');
      localStorage.setItem('cgui_guide_tour_done', '1');
      localStorage.setItem('cgui-onboarding-dismissed', '1');
      localStorage.setItem('cgui-env-dismissed', '1');
    } catch { /* ignore */ }
  });
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('body', { state: 'visible', timeout: 15_000 });
  await page.waitForTimeout(450);
  // 若出现首次引导遮罩，按常规跳过/关闭
  const skipBtn = page.getByRole('button', { name: /跳过|稍后再说|开始使用|关闭/ }).first();
  if (await skipBtn.isVisible().catch(() => false)) {
    const onboarding = page.locator('[data-testid="onboarding-modal"], [data-testid="welcome-modal"]').first();
    if (await onboarding.isVisible().catch(() => false)) {
      await skipBtn.click().catch(() => {});
      await page.waitForTimeout(200);
    }
  }
}

export async function openSessionByTitle(page, titleText, workspaceName = null) {
  const projRow = workspaceName
    ? page.locator('[data-cgui="project-row"]').filter({ hasText: workspaceName }).first()
    : page.locator('[data-cgui="project-row"]').first();
  await expect(projRow, `侧栏须显示工作区 ${workspaceName || '(首个)'}`).toBeVisible({ timeout: 15_000 });
  if ((await projRow.getAttribute('aria-expanded')) === 'false') {
    await projRow.click();
  }
  const row = page.locator('[data-cgui="session-row"]').filter({ hasText: titleText }).first();
  await expect(row, `展开工作区后须显示会话「${titleText}」`).toBeVisible({ timeout: 15_000 });
  await row.click();
  await expect(page.locator('[data-cgui="composer"]').first(), '打开会话后输入区须可见').toBeVisible({ timeout: 15_000 });
  return row;
}

export async function openSettingsModal(page, tabId = null) {
  let modal = page.locator('[data-testid="settings-modal-panel"]').first();
  if (!(await modal.isVisible().catch(() => false))) {
    await page.keyboard.press(`${MOD_KEY}+,`);
    if (!(await modal.isVisible().catch(() => false))) {
      const btn = page.getByRole('button', { name: /^设置$|打开设置/ }).first();
      if (await btn.isVisible().catch(() => false)) await btn.click();
    }
    await expect(modal, '设置中心 [data-testid="settings-modal-panel"] 须可见').toBeVisible({ timeout: 10_000 });
  }
  if (tabId) {
    const tab = modal.locator(`[data-testid="settings-tab-${tabId}"]`).first();
    if (await tab.isVisible().catch(() => false)) {
      await tab.click();
      await page.waitForTimeout(120);
    }
  }
  return modal;
}

export async function closeSettingsModal(page) {
  const modal = page.locator('[data-testid="settings-modal-panel"]').first();
  if (!(await modal.isVisible().catch(() => false))) return;
  const closeBtn = modal.getByRole('button', { name: /关闭/ }).first();
  if (await closeBtn.isVisible().catch(() => false)) {
    await closeBtn.click();
  } else {
    await page.keyboard.press('Escape');
  }
  await expect(modal).toBeHidden({ timeout: 6_000 });
}

export async function openMoreMenu(page) {
  const cands = [
    page.locator('[data-testid="session-more"], [data-testid="chat-header-more"]'),
    page.locator('button[title="更多"], button[aria-label="更多"], button[title^="更多"], button[aria-label^="更多"]'),
    page.getByRole('button', { name: /更多/ }),
  ];
  for (const cand of cands) {
    const n = await cand.count();
    for (let i = n - 1; i >= 0; i -= 1) {
      const b = cand.nth(i);
      if (!(await b.isVisible().catch(() => false))) continue;
      await b.click().catch(() => {});
      if (await page.getByTestId('xs-inbound-select').first().isVisible({ timeout: 1_500 }).catch(() => false)) {
        return true;
      }
      await page.keyboard.press('Escape').catch(() => {});
    }
  }
  return false;
}

export async function stubPermissions(page) {
  const queue = [];
  const responded = [];
  await page.route('**/api/permissions/pending', (r) => r.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ items: queue }),
  }));
  await page.route('**/api/permissions/respond/**', async (r) => {
    const id = decodeURIComponent(new URL(r.request().url()).pathname.split('/').pop() || '');
    let body = {};
    try { body = JSON.parse(r.request().postData() || '{}'); } catch { /* ignore */ }
    responded.push({ id, body });
    const i = queue.findIndex((x) => x.id === id);
    if (i >= 0) queue.splice(i, 1);
    await r.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
  });
  await page.route('**/api/chat/permission-mode', (r) => r.fulfill({
    status: 200,
    contentType: 'application/json',
    body: '{"ok":true}',
  }));
  const refetch = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  return {
    responded,
    push: async (item) => {
      queue.push({ nonce: `nonce-${item.id}`, createdAt: Date.now(), sessionId: null, ...item });
      await refetch();
    },
    clear: async () => {
      queue.length = 0;
      await refetch();
    },
    answersFor: (id) => responded.filter((x) => x.id === id).map((x) => x.body),
  };
}

/** 派发 IME 组字态键盘事件（isComposing: true / keyCode: 229） */
export async function dispatchImeKey(locator, key = 'Enter') {
  await locator.evaluate((el, k) => {
    const ev = new KeyboardEvent('keydown', { key: k, isComposing: true, bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'keyCode', { value: 229 });
    el.dispatchEvent(ev);
  }, key);
}

/** 计算 RGB/RGBA 相对亮度与 WCAG 对比度 */
export function parseCssColor(raw) {
  const m = String(raw || '').match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,/\s]+([\d.]+))?\s*\)/i);
  if (!m) return null;
  return {
    r: Number(m[1]),
    g: Number(m[2]),
    b: Number(m[3]),
    a: m[4] === undefined ? 1 : Number(m[4]),
  };
}

export function contrastRatio(fg, bg) {
  const lum = (c) => {
    const ch = [c.r, c.g, c.b].map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
  };
  const l1 = lum(fg);
  const l2 = lum(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

/** 抓取目标容器内首个可见自定义下拉框，若仍为原生 <select> 直接断言失败 */
export async function requireFirstCustomCombobox(scope, contextDesc) {
  const nativeCount = await scope.locator('select:visible').count();
  const combo = scope.locator('[role="combobox"]:visible').first();
  const comboCount = await combo.count();
  expect(
    comboCount,
    `${contextDesc}：须提供标准 role="combobox" 自定义下拉控件（当前原生 <select> 数=${nativeCount}）`,
  ).toBeGreaterThan(0);
  return combo;
}

/** 打开设置中心各页签并收集可见下拉控件统计 */
export const SETTINGS_TABS_TO_AUDIT = [
  'general',
  'appearance',
  'notifications',
  'shortcuts',
  'provider',
  'usage',
  'memory',
  'agents',
  'extensions',
  'browser',
  'computer',
  'automations',
  'permissions',
  'hooks_git',
  'runtime',
  'data',
  'projects',
  'about',
];
