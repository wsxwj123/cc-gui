// r362 离线本地可控测试站点（独占端口段 6941–6979，支持仅 IPv4 127.0.0.1 与仅 IPv6 ::1 双栈监听）
import http from 'node:http';
import { findFreePort, releasePort } from './harness.mjs';

function buildTargetHandler(tag) {
  const requests = [];
  const interactions = [];

  const handler = (req, res) => {
    const u = new URL(req.url || '/', 'http://localhost');
    requests.push({
      method: req.method,
      path: u.pathname,
      query: u.search,
      host: req.headers.host || '',
      at: Date.now(),
    });

    if (u.pathname === '/report' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        try {
          interactions.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch { /* ignore */ }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      });
      return;
    }

    if (u.pathname === '/home') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>R362 Custom Home (${tag})</title></head>
        <body style="margin:0;padding:24px;font-family:sans-serif;background:#ffffff;color:#0f172a;">
          <h1 id="r362-home-heading">R362_CUSTOM_HOME_READY</h1>
          <p id="r362-home-tag">${tag}</p>
          <a id="go-other" href="/other">Go Other</a>
        </body></html>`);
      return;
    }

    if (u.pathname === '/other') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>R362 Other Page (${tag})</title></head>
        <body style="margin:0;padding:24px;font-family:sans-serif;background:#f8fafc;color:#0f172a;">
          <h1 id="r362-other-heading">R362_OTHER_PAGE_READY</h1>
        </body></html>`);
      return;
    }

    if (u.pathname === '/a' || u.pathname === '/page-a') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>R362 Page A (${tag})</title></head>
        <body style="margin:0;padding:24px;font-family:sans-serif;background:#ffffff;color:#111827;">
          <h1 id="heading-a">R362_TARGET_PAGE_A</h1>
          <p id="para-a">R362 本地与受管验证段落 Alpha (${tag})。</p>
          <button id="btn-a" type="button" style="padding:10px 18px;font-size:16px;">R362 Action A</button>
        </body></html>`);
      return;
    }

    if (u.pathname === '/page-b') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>R362 Page B (${tag})</title></head>
        <body style="margin:0;padding:24px;font-family:sans-serif;background:#f8fafc;color:#0f172a;">
          <h1 id="heading-b">R362_TARGET_PAGE_B</h1>
          <p id="para-b">R362 验证段落 Beta (${tag})。</p>
        </body></html>`);
      return;
    }

    if (u.pathname === '/interactive') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>R362 Interactive Page</title>
        <style>
          * { box-sizing: border-box; }
          body { margin: 0; padding: 0; font-family: sans-serif; background: #ffffff; color: #111; }
          #counter-btn {
            position: absolute; left: 24px; top: 32px; width: 200px; height: 48px;
            font-size: 16px; background: #2563eb; color: #fff; border: none; border-radius: 6px; cursor: pointer;
          }
          #text-input {
            position: absolute; left: 24px; top: 100px; width: 240px; height: 42px;
            font-size: 16px; padding: 6px 10px; border: 2px solid #334155;
          }
        </style></head>
        <body>
          <button id="counter-btn" type="button">R362 Click: 0</button>
          <input id="text-input" type="text" placeholder="Type here" />
          <script>
            let count = 0;
            const btn = document.getElementById('counter-btn');
            btn.addEventListener('click', () => {
              count += 1;
              btn.textContent = 'R362 Click: ' + count;
              fetch('/report', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'click', count }) }).catch(() => {});
            });
          </script>
        </body></html>`);
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><title>R362 Root (${tag})</title></head>
      <body style="margin:0;padding:24px;font-family:sans-serif;background:#ffffff;color:#0f172a;">
        <h1 id="r362-root-heading">R362_DEV_SERVER_OK_${tag}</h1>
        <p id="r362-path">${u.pathname}</p>
      </body></html>`);
  };

  return { handler, requests, interactions };
}

/** 启动仅 IPv4 (127.0.0.1) 本地可控测试站点（端口严格来自 6941–6979） */
export async function createTargetServer({ tag = 'ipv4' } = {}) {
  const port = await findFreePort('127.0.0.1');
  const { handler, requests, interactions } = buildTargetHandler(tag);
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return {
    port,
    host: '127.0.0.1',
    baseURL: `http://127.0.0.1:${port}`,
    localhostURL: `http://localhost:${port}`,
    appLocalhostURL: `http://app.localhost:${port}`,
    requests,
    interactions,
    clearEvents() {
      requests.length = 0;
      interactions.length = 0;
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
      releasePort(port);
    },
  };
}

/** 启动仅 IPv6 (::1, ipv6Only: true) 本地可控测试站点（端口严格来自 6941–6979） */
export async function createIpv6OnlyTargetServer({ tag = 'ipv6' } = {}) {
  const port = await findFreePort('::1', { ipv6Only: true });
  const { handler, requests, interactions } = buildTargetHandler(tag);
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ port, host: '::1', ipv6Only: true }, resolve);
  });
  return {
    port,
    host: '::1',
    baseURL: `http://[::1]:${port}`,
    requests,
    interactions,
    clearEvents() {
      requests.length = 0;
      interactions.length = 0;
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
      releasePort(port);
    },
  };
}
