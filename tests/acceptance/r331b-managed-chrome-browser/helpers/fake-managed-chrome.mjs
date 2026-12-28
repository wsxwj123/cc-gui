#!/usr/bin/env node
// r331b 外部假托管浏览器桩（可执行脚本，仅在外部模拟受控 Chromium CLI + CDP HTTP/WS 与故障注入）
// 铁规：
//   - 不导入任何项目内部模块，仅使用 Node 内置模块与工作区 ws 包；
//   - 仅监听 127.0.0.1（除非测试故障模式显式要求写入错误 DevToolsActivePort）；
//   - 通过外部状态文件 R331B_FAKE_CHROME_STATE 控制故障模式，将调用轨迹与派生子进程 PID 写入日志。
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { WebSocketServer } from 'ws';

const argv = process.argv.slice(2);
const statePath = process.env.R331B_FAKE_CHROME_STATE || '';
const callsLogPath = process.env.R331B_FAKE_CHROME_CALLS || '';
const pidLogPath = process.env.R331B_FAKE_CHROME_PIDS || '';
const globalPidFile = process.env.R331B_PIDFILE || '';

function readState() {
  if (!statePath) return {};
  try {
    return JSON.parse(fs.readFileSync(statePath, 'utf8')) || {};
  } catch {
    return {};
  }
}

function appendSafe(p, line) {
  if (!p) return;
  try { fs.appendFileSync(p, line); } catch { /* ignore */ }
}

function recordPid(name, pid) {
  if (!pid) return;
  appendSafe(pidLogPath, `${name} ${pid}\n`);
  appendSafe(globalPidFile, `${name} ${pid}\n`);
}

function parseFlag(prefix) {
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith(`${prefix}=`)) return a.slice(prefix.length + 1);
    if (a === prefix && argv[i + 1]) return argv[i + 1];
  }
  return null;
}

const state = readState();

// 1) --version 查询
if (argv.includes('--version') || argv.includes('-v')) {
  const ver = state.version || '135.0.7049.95';
  process.stdout.write(`Google Chrome ${ver}\n`);
  process.exit(0);
}

const userDataDir = parseFlag('--user-data-dir') || process.cwd();
const requestedPortRaw = parseFlag('--remote-debugging-port');
const requestedPort = requestedPortRaw !== null ? Number(requestedPortRaw) : 0;
const hasMockKeychain = argv.includes('--use-mock-keychain') || argv.includes('--password-store=basic');

appendSafe(callsLogPath, `${JSON.stringify({
  ts: Date.now(),
  pid: process.pid,
  ppid: process.ppid,
  argv,
  userDataDir,
  requestedPort,
  hasMockKeychain,
})}\n`);
recordPid('fake-managed-chrome', process.pid);

const mode = state.mode || 'normal';

// 2) 故障模式：启动即退出
if (mode === 'exit-immediately') {
  process.stderr.write('[fake-managed-chrome] simulated immediate startup crash\n');
  process.exit(Number(state.exitCode ?? 1));
}

// 派生无害渲染器子进程以检验 close 时整棵进程树被清理
let helperChild = null;
if (state.spawnHelper !== false) {
  helperChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000);'], { stdio: 'ignore' });
  recordPid('fake-managed-chrome-renderer', helperChild.pid);
}

// 合法最小 1x1 JPEG（带 SOI/APP0/DQT/SOF0/DHT/SOS/EOI 魔数 FF D8 FF ... FF D9）
const MINIMAL_JPEG = Buffer.from(
  'ffd8ffe000104a46494600010101004800480000ffdb004300030202020202030202020303030304060404040404080606050609080a0a090809090a0c0f0c0a0b0e0b09090d110d0e0f101011100a0c12131210130f101010ffc0000b080001000101011100ffc40014000100000000000000000000000000000009ffc40014100100000000000000000000000000000000ffda0008010100003f00d2cf20ffd9',
  'hex',
);

function buildScreenshotBase64(curMode) {
  if (curMode === 'screenshot-oversize') {
    // 超过 2 MiB 的合法头 JPEG 载荷
    const pad = Buffer.alloc(2 * 1024 * 1024 + 65_536, 0x41);
    return Buffer.concat([MINIMAL_JPEG.subarray(0, MINIMAL_JPEG.length - 2), pad, Buffer.from([0xff, 0xd9])]).toString('base64');
  }
  return MINIMAL_JPEG.toString('base64');
}

const initialUrl = argv.find((a) => /^https?:\/\/|^about:blank$/i.test(a)) || 'about:blank';
let tabSeq = 1;
const tabs = [
  {
    id: `tab-${tabSeq}`,
    title: initialUrl === 'about:blank' ? 'about:blank' : `Fake Page (${initialUrl})`,
    url: initialUrl,
    history: [{ id: 1, url: initialUrl, title: initialUrl === 'about:blank' ? 'about:blank' : `Fake Page (${initialUrl})` }],
    historyIndex: 0,
    active: true,
  },
];

function serializeTab(t, port) {
  return {
    id: t.id,
    type: 'page',
    title: t.title,
    url: t.url,
    webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${t.id}`,
    devtoolsFrontendUrl: `/devtools/inspector.html?ws=127.0.0.1:${port}/devtools/page/${t.id}`,
  };
}

const browserUuid = crypto.randomUUID();
const server = http.createServer((req, res) => {
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const u = new URL(req.url || '/', `http://127.0.0.1:${port}`);
  const p = u.pathname;

  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (p === '/json/version') {
    res.end(JSON.stringify({
      Browser: `Chrome/${state.version || '135.0.7049.95'}`,
      'Protocol-Version': '1.3',
      'User-Agent': 'Mozilla/5.0 FakeManagedChrome/135.0',
      webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/${browserUuid}`,
    }));
    return;
  }
  if (p === '/json/list' || p === '/json') {
    res.end(JSON.stringify(tabs.map((t) => serializeTab(t, port))));
    return;
  }
  if (p.startsWith('/json/new')) {
    const rawTarget = u.search ? decodeURIComponent(u.search.slice(1)) : 'about:blank';
    const nextUrl = rawTarget || 'about:blank';
    tabSeq += 1;
    for (const t of tabs) t.active = false;
    const nt = {
      id: `tab-${tabSeq}`,
      title: nextUrl === 'about:blank' ? 'about:blank' : `Fake Page (${nextUrl})`,
      url: nextUrl,
      history: [{ id: 1, url: nextUrl, title: nextUrl === 'about:blank' ? 'about:blank' : `Fake Page (${nextUrl})` }],
      historyIndex: 0,
      active: true,
    };
    tabs.push(nt);
    res.end(JSON.stringify(serializeTab(nt, port)));
    return;
  }
  if (p.startsWith('/json/activate/')) {
    const id = decodeURIComponent(p.slice('/json/activate/'.length));
    const found = tabs.find((t) => t.id === id);
    if (!found) {
      res.statusCode = 404;
      res.end('Target not found');
      return;
    }
    for (const t of tabs) t.active = t.id === id;
    res.end('Target activated');
    return;
  }
  if (p.startsWith('/json/close/')) {
    const id = decodeURIComponent(p.slice('/json/close/'.length));
    const idx = tabs.findIndex((t) => t.id === id);
    if (idx < 0) {
      res.statusCode = 404;
      res.end('Target not found');
      return;
    }
    tabs.splice(idx, 1);
    res.end('Target is closing');
    return;
  }
  res.statusCode = 404;
  res.end(JSON.stringify({ error: 'not found' }));
});

const wss = new WebSocketServer({ server });

wss.on('connection', (ws, req) => {
  const urlPath = req.url || '';
  const pageMatch = urlPath.match(/^\/devtools\/page\/([^/?]+)/);
  const boundTabId = pageMatch ? decodeURIComponent(pageMatch[1]) : null;

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(String(raw)); } catch { return; }
    const { id, method, params = {} } = msg;
    const curState = readState();
    const curMode = curState.mode || mode;

    const reply = (result) => ws.send(JSON.stringify({ id, result }));
    const replyErr = (code, message) => ws.send(JSON.stringify({ id, error: { code, message } }));
    const currentTab = () => (boundTabId ? tabs.find((t) => t.id === boundTabId) : tabs.find((t) => t.active) || tabs[0]);

    if (method === 'Target.getTargets') {
      return reply({
        targetInfos: tabs.map((t) => ({ targetId: t.id, type: 'page', title: t.title, url: t.url, attached: false })),
      });
    }
    if (method === 'Target.createTarget') {
      tabSeq += 1;
      const nextUrl = params.url || 'about:blank';
      for (const t of tabs) t.active = false;
      const nt = {
        id: `tab-${tabSeq}`,
        title: `Fake Page (${nextUrl})`,
        url: nextUrl,
        history: [{ id: 1, url: nextUrl, title: `Fake Page (${nextUrl})` }],
        historyIndex: 0,
        active: true,
      };
      tabs.push(nt);
      return reply({ targetId: nt.id });
    }
    if (method === 'Target.closeTarget') {
      const idx = tabs.findIndex((t) => t.id === params.targetId);
      if (idx >= 0) tabs.splice(idx, 1);
      return reply({ success: idx >= 0 });
    }
    if (method === 'Target.activateTarget') {
      for (const t of tabs) t.active = t.id === params.targetId;
      return reply({});
    }
    if (method === 'Page.enable' || method === 'Runtime.enable' || method === 'Fetch.enable' || method === 'DOM.enable') {
      return reply({});
    }
    if (method === 'Page.navigate') {
      if (curMode === 'navigate-hang') {
        return; // 刻意不响应，用于模拟导航超时
      }
      const t = currentTab();
      if (!t) return replyErr(-32000, 'Tab not found');
      const nextUrl = String(params.url || 'about:blank');
      t.url = nextUrl;
      t.title = `Fake Page (${nextUrl})`;
      t.history = t.history.slice(0, t.historyIndex + 1);
      t.history.push({ id: t.history.length + 1, url: nextUrl, title: t.title });
      t.historyIndex = t.history.length - 1;
      reply({ frameId: `frame-${t.id}`, loaderId: crypto.randomUUID() });
      ws.send(JSON.stringify({ method: 'Page.loadEventFired', params: { timestamp: Date.now() / 1000 } }));
      return;
    }
    if (method === 'Page.reload') {
      return reply({});
    }
    if (method === 'Page.getNavigationHistory') {
      const t = currentTab();
      if (!t) return replyErr(-32000, 'Tab not found');
      return reply({ currentIndex: t.historyIndex, entries: t.history });
    }
    if (method === 'Page.navigateToHistoryEntry') {
      const t = currentTab();
      if (!t) return replyErr(-32000, 'Tab not found');
      const idx = t.history.findIndex((e) => e.id === params.entryId);
      if (idx < 0) return replyErr(-32000, 'History entry not found');
      t.historyIndex = idx;
      t.url = t.history[idx].url;
      t.title = t.history[idx].title;
      return reply({});
    }
    if (method === 'Page.captureScreenshot') {
      if (curMode === 'screenshot-hang') {
        return; // 刻意不响应，用于模拟截图超时
      }
      return reply({ data: buildScreenshotBase64(curMode) });
    }
    if (method === 'Page.bringToFront') {
      if (curMode === 'focus-blocked') {
        return replyErr(-32000, 'Foreground focus blocked');
      }
      return reply({});
    }
    if (method === 'Runtime.evaluate') {
      const t = currentTab();
      return reply({
        result: {
          type: 'object',
          value: { title: t?.title || '', url: t?.url || 'about:blank', selection: '' },
        },
      });
    }
    return reply({});
  });
});

const listenPort = Number.isInteger(requestedPort) && requestedPort > 0 ? requestedPort : 0;
server.listen(listenPort, '127.0.0.1', () => {
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : 0;
  try { fs.mkdirSync(userDataDir, { recursive: true }); } catch { /* ignore */ }
  const portFile = path.join(userDataDir, 'DevToolsActivePort');

  if (mode === 'bad-port-file') {
    // 指向受保护端口 6677，验证宿主拒连受保护端口
    fs.writeFileSync(portFile, `6677\n/devtools/browser/${browserUuid}\n`, 'utf8');
  } else if (mode === 'non-loopback') {
    // 伪报非回环调试地址，验证宿主强制校验监听归属
    fs.writeFileSync(portFile, `${actualPort}\n/devtools/browser/${browserUuid}\n`, 'utf8');
    process.stderr.write(`DevTools listening on ws://0.0.0.0:${actualPort}/devtools/browser/${browserUuid}\n`);
    return;
  } else {
    fs.writeFileSync(portFile, `${actualPort}\n/devtools/browser/${browserUuid}\n`, 'utf8');
  }

  process.stderr.write(`DevTools listening on ws://127.0.0.1:${actualPort}/devtools/browser/${browserUuid}\n`);
});

function shutdown() {
  try { wss.close(); } catch { /* ignore */ }
  try { server.close(); } catch { /* ignore */ }
  if (helperChild) { try { helperChild.kill('SIGTERM'); } catch { /* ignore */ } }
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
