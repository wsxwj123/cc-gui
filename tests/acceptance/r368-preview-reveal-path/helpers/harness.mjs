// r368-preview-reveal-path 纯黑盒验收脚手架（零内部模块导入，端口硬隔离 6890–6899）
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SUITE_DIR = path.resolve(__dirname, '..');
export const WORKTREE = path.resolve(SUITE_DIR, '..', '..', '..');
export const SERVER_ENTRY = path.join(WORKTREE, 'server', 'index.js');

export const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799]);
export const PORT_MIN = 6890;
export const PORT_MAX = 6899;

const allocatedPorts = new Set();
const activeChildPids = new Set();

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const newUuid = () => crypto.randomUUID();
export const encodeProjectHash = (dirPath) => {
  let real = dirPath;
  try { real = fs.realpathSync(dirPath); } catch { /* 忽略 */ }
  return real.replace(/[^a-zA-Z0-9-]/g, '-');
};

const CRC_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    tbl[n] = c >>> 0;
  }
  return tbl;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

export function makeSolidPng(width = 64, height = 64, [r, g, b, a = 255] = [0x25, 0x63, 0xeb, 255]) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const rowSize = 1 + width * 4;
  const raw = Buffer.alloc(rowSize * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowSize;
    raw[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      const p = rowStart + 1 + x * 4;
      raw[p] = r; raw[p + 1] = g; raw[p + 2] = b; raw[p + 3] = a;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

process.on('exit', () => {
  for (const pid of activeChildPids) {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* 忽略 */ }
    try { process.kill(pid, 'SIGKILL'); } catch { /* 忽略 */ }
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

async function waitFor(fn, timeoutMs = 15_000, stepMs = 60) {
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
  const pf = process.env.R368_PIDFILE;
  if (pf) {
    try { fs.appendFileSync(pf, `${name} ${pid}\n`); } catch { /* 忽略 */ }
  }
}

export async function startIsolatedServer({ tag = 'srv' } = {}) {
  const baseTmp = fs.existsSync('/private/var/tmp') ? '/private/var/tmp' : fs.realpathSync(os.tmpdir());
  const runDir = fs.realpathSync(fs.mkdtempSync(path.join(baseTmp, `cgui-r368-${tag}-`)));
  const home = path.join(runDir, 'home');
  const tmpDir = path.join(runDir, 'tmp');
  const wsRoot = path.join(home, 'workspaces');
  fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude-gui'), { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(wsRoot, { recursive: true });

  let ver = '0.0.0';
  try { ver = JSON.parse(fs.readFileSync(path.join(WORKTREE, 'package.json'), 'utf8')).version || ver; } catch { /* 忽略 */ }
  fs.writeFileSync(path.join(home, '.claude-gui', 'prefs.json'), `${JSON.stringify({ releaseNotesSeen: ver }, null, 2)}\n`);
  fs.writeFileSync(path.join(home, '.claude-gui', 'permission-guide-shown.flag'), `${new Date().toISOString()}\n`);
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), `${JSON.stringify({ model: 'claude-sonnet-4-6', env: {} }, null, 2)}\n`);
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
    try { logTail = fs.readFileSync(logPath, 'utf8').slice(-1500); } catch { /* 忽略 */ }
    throw new Error(`隔离后端启动失败 (port=${port}, exit=${child?.exitCode}):\n${logTail}`);
  }

  await fetch(`${base}/api/onboarding/dismiss`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'dismiss' }),
    signal: AbortSignal.timeout(3000),
  }).catch(() => {});

  const createWorkspaceWithFiles = (dirName) => {
    const cwd = path.join(wsRoot, dirName);
    fs.mkdirSync(cwd, { recursive: true });
    const real = fs.realpathSync(cwd);
    const jsFile = path.join(real, 'demo.js');
    const mdFile = path.join(real, 'notes.md');
    const htmlFile = path.join(real, 'report.html');
    const imgFile = path.join(real, 'chart.png');
    fs.writeFileSync(jsFile, 'export const answer = 42;\n', 'utf8');
    fs.writeFileSync(mdFile, '# 预览笔记\n\n测试 Markdown 文件。\n', 'utf8');
    fs.writeFileSync(htmlFile, '<!doctype html><html><body><h1>Demo Report</h1></body></html>\n', 'utf8');
    fs.writeFileSync(imgFile, makeSolidPng(120, 90));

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
    try { tObj = JSON.parse(fs.readFileSync(trustFile, 'utf8')) || {}; } catch { /* 忽略 */ }
    if (!Array.isArray(tObj.ccGui)) tObj.ccGui = [];
    if (!tObj.ccGui.includes(real)) tObj.ccGui.push(real);
    fs.writeFileSync(trustFile, `${JSON.stringify(tObj, null, 2)}\n`);
    return { cwd: real, hash, pDir, name: path.basename(real), files: { jsFile, mdFile, htmlFile, imgFile } };
  };

  const writeSession = (ws, { title, userText, assistantText }) => {
    const sid = newUuid();
    const uUuid = newUuid();
    const aUuid = newUuid();
    const ts1 = new Date(Date.now() - 20_000).toISOString();
    const ts2 = new Date(Date.now() - 10_000).toISOString();
    const lines = [
      {
        type: 'system',
        subtype: 'init',
        uuid: newUuid(),
        sessionId: sid,
        cwd: ws.cwd,
        timestamp: ts1,
      },
      {
        type: 'user',
        uuid: uUuid,
        parentUuid: null,
        sessionId: sid,
        cwd: ws.cwd,
        timestamp: ts1,
        message: { role: 'user', content: userText },
      },
      {
        type: 'assistant',
        uuid: aUuid,
        parentUuid: uUuid,
        sessionId: sid,
        cwd: ws.cwd,
        timestamp: ts2,
        message: {
          id: `msg_${sid.slice(0, 8)}`,
          role: 'assistant',
          content: [{ type: 'text', text: assistantText }],
        },
      },
      { type: 'custom-title', customTitle: title, sessionId: sid },
    ];
    fs.writeFileSync(path.join(ws.pDir, `${sid}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
    return { sid, title };
  };

  const cleanup = async () => {
    if (child && child.exitCode === null) {
      const pid = child.pid;
      if (process.platform !== 'win32') {
        try { process.kill(-pid, 'SIGTERM'); } catch { /* 忽略 */ }
      }
      try { child.kill('SIGTERM'); } catch { /* 忽略 */ }
      const end = Date.now() + 4500;
      while (child.exitCode === null && Date.now() < end) await sleep(60);
      if (child.exitCode === null) {
        if (process.platform !== 'win32') {
          try { process.kill(-pid, 'SIGKILL'); } catch { /* 忽略 */ }
        }
        try { child.kill('SIGKILL'); } catch { /* 忽略 */ }
      }
    }
    try { fs.closeSync(logFd); } catch { /* 忽略 */ }
    releasePort(port);
    releasePort(oaPort);
    releasePort(anPort);
    releasePort(gmPort);
    try { fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch { /* 忽略 */ }
  };

  return { base, home, createWorkspaceWithFiles, writeSession, cleanup };
}

export async function bootApp(page, baseUrl, { mockRestricted = false } = {}) {
  await page.route('**/api/version-check*', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
  await page.route('**/api/claude-version-check*', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
  if (mockRestricted) {
    await page.route('**/api/auth/status*', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        isLocal: false,
        authenticated: true,
        viaTunnel: true,
        accessProfile: 'readonly-approve',
        needsPassword: false,
      }),
    }));
  }
  await page.addInitScript(() => {
    try {
      localStorage.setItem('cgui-tour-seen', '1');
      localStorage.setItem('cgui-onboarding-dismissed', '1');
    } catch { /* 忽略 */ }
  });
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.locator('[data-cgui="sidebar"]').first().waitFor({ state: 'visible', timeout: 15_000 });
}

export async function openSessionByTitle(page, title) {
  const projRow = page.locator('[data-cgui="project-row"]').first();
  await projRow.waitFor({ state: 'visible', timeout: 12_000 });
  const expanded = await projRow.getAttribute('aria-expanded');
  if (expanded === 'false') {
    await projRow.click();
  }
  const row = page.locator('[data-cgui="session-row"]').filter({ hasText: title }).first();
  await row.waitFor({ state: 'visible', timeout: 12_000 });
  await row.click();
}
