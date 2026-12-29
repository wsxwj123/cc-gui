// r347 离线本地可控测试站点 + 跨源子帧服务 + 零外连陷阱服务器（端口严格来自 6741–6769）
// 为零打扰纯浏览、多选标注/样式色块、跨滚动裁图、本地直连/实时画布分流、零外连逃逸陷阱、
// B19 5,000 节点 HiDPI 敏感遮罩与 B20 >30,000 节点 / >2,000 敏感候选 Fail-Closed 提供确定性页面。
import http from 'node:http';
import { findFreePort, releasePort } from './harness.mjs';

export async function createTargetServer({ withSubframeServer = false, withTrapServer = false } = {}) {
  const port = await findFreePort('127.0.0.1');
  let subframePort = null;
  let subframeServer = null;
  let trapPort = null;
  let trapServer = null;

  const trapHits = [];

  if (withSubframeServer) {
    subframePort = await findFreePort('127.0.0.1');
    subframeServer = http.createServer((req, res) => {
      const u = new URL(req.url || '/', `http://127.0.0.1:${subframePort}`);
      if (u.pathname === '/cross-red') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>Cross Red Sensitive</title></head>
          <body style="margin:0;padding:0;background:#ff0000;width:100vw;height:100vh;overflow:hidden;">
            <input id="xorigin-pwd" type="password" value="CROSS_ORIGIN_PWD_SECRET" style="width:100%;height:100%;background:#ff0000;color:#ff0000;border:0;" />
          </body></html>`);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Cross Origin Subframe</title></head>
        <body style="margin:0;padding:12px;background:#fef3c7;font-family:sans-serif;">
          <p id="subframe-ok">CROSS_ORIGIN_SUBFRAME_LOADED</p>
          <input type="password" value="IFRAME_PWD_SECRET_555" />
        </body></html>`);
    });
    await new Promise((resolve, reject) => {
      subframeServer.once('error', reject);
      subframeServer.listen(subframePort, '127.0.0.1', resolve);
    });
  }

  if (withTrapServer) {
    trapPort = await findFreePort('127.0.0.1');
    trapServer = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        trapHits.push({
          kind: 'http',
          method: req.method,
          url: req.url,
          headers: { ...req.headers },
          body: Buffer.concat(chunks).toString('utf8').slice(0, 500),
          at: Date.now(),
        });
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
        });
        res.end('TRAP_HIT');
      });
    });
    trapServer.on('upgrade', (req, socket) => {
      trapHits.push({
        kind: 'ws-upgrade',
        method: req.method,
        url: req.url,
        headers: { ...req.headers },
        at: Date.now(),
      });
      try {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
      } catch { /* ignore */ }
    });
    await new Promise((resolve, reject) => {
      trapServer.once('error', reject);
      trapServer.listen(trapPort, '127.0.0.1', resolve);
    });
  }

  const requests = [];
  const interactions = [];

  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    requests.push({ method: req.method, path: u.pathname, query: u.search, at: Date.now() });

    if (u.pathname === '/report' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        try {
          interactions.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch { /* ignore */ }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end('{"ok":true}');
      });
      return;
    }

    if (u.pathname === '/page-a') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>R347 Page A</title>
        <style>
          body { margin: 0; padding: 24px; font-family: sans-serif; background: #ffffff; color: #111827; }
          #btn-a { padding: 10px 18px; font-size: 16px; background: #2563eb; color: #ffffff; border: none; border-radius: 6px; }
        </style></head>
        <body>
          <h1 id="heading-a">R347 Local Direct Page A</h1>
          <button id="btn-a" type="button">Direct Button A</button>
          <svg id="local-svg" width="120" height="60" viewBox="0 0 120 60" style="display:block;margin-top:16px;">
            <rect id="local-svg-rect" class="svg-card-box" x="4" y="4" width="112" height="52" rx="8" fill="#10b981"/>
          </svg>
        </body></html>`);
      return;
    }

    if (u.pathname === '/page-b') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>R347 Page B</title></head>
        <body style="margin:0;padding:24px;font-family:sans-serif;background:#f8fafc;color:#0f172a;">
          <h1 id="heading-b">R347 Page B</h1>
          <button id="btn-b" type="button" style="padding:10px 18px;background:#7c3aed;color:#fff;border:0;border-radius:6px;">Page B Button</button>
        </body></html>`);
      return;
    }

    if (u.pathname === '/interactive') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>R347 Interactive Canvas Page</title>
        <style>
          * { box-sizing: border-box; }
          body { margin: 0; padding: 0; font-family: sans-serif; background: #ffffff; color: #111827; }
          #hero-btn {
            position: absolute; left: 28px; top: 32px; width: 200px; height: 48px;
            font-size: 16px; background: #2563eb; color: #ffffff; border: 2px solid #1d4ed8; border-radius: 8px; cursor: pointer;
          }
          #secondary-btn {
            position: absolute; left: 252px; top: 32px; width: 180px; height: 48px;
            font-size: 15px; background: #10b981; color: #ffffff; border: none; border-radius: 8px; cursor: pointer;
          }
          #third-btn {
            position: absolute; left: 28px; top: 100px; width: 180px; height: 44px;
            font-size: 14px; background: #f59e0b; color: #111827; border: none; border-radius: 6px; cursor: pointer;
          }
          #fourth-btn {
            position: absolute; left: 230px; top: 100px; width: 180px; height: 44px;
            font-size: 14px; background: #ec4899; color: #ffffff; border: none; border-radius: 6px; cursor: pointer;
          }
          #demo-svg {
            position: absolute; left: 28px; top: 164px; width: 160px; height: 70px; display: block;
          }
          #nav-link {
            position: absolute; left: 220px; top: 182px; font-size: 15px; color: #2563eb;
          }
          #pwd-field {
            position: absolute; left: 28px; top: 256px; width: 240px; height: 42px;
            font-size: 15px; border: 2px solid #dc2626; padding: 4px 8px;
          }
          #tall-area { height: 2400px; padding-top: 900px; }
          #bottom-target {
            margin-left: 40px; width: 240px; height: 56px;
            background: #7c3aed; color: #ffffff; border: 0; border-radius: 8px; font-size: 16px;
          }
        </style></head>
        <body>
          <button id="hero-btn" class="primary-cta" type="button">Primary Hero CTA</button>
          <button id="secondary-btn" class="secondary-cta" type="button">Secondary CTA</button>
          <button id="third-btn" type="button">Third Action</button>
          <button id="fourth-btn" type="button">Fourth Action</button>
          <svg id="demo-svg" viewBox="0 0 160 70" xmlns="http://www.w3.org/2000/svg">
            <rect id="svg-badge" class="badge-shape active-pill" x="8" y="8" width="144" height="54" rx="10" fill="#0ea5e9"/>
          </svg>
          <a id="nav-link" href="#clicked-ok">Safe Anchor Link</a>
          <input id="pwd-field" type="password" value="R347_INTERACTIVE_SECRET_999" />
          <div id="tall-area">
            <button id="bottom-target" type="button">Bottom Scrolled Target</button>
          </div>
          <script>
            let clicks = 0;
            const report = (p) => fetch('/report', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(p),
            }).catch(() => {});
            document.getElementById('hero-btn').addEventListener('click', () => {
              clicks += 1;
              document.getElementById('hero-btn').textContent = 'Clicked: ' + clicks;
              report({ kind: 'click', target: 'hero-btn', count: clicks });
            });
            window.addEventListener('hashchange', () => {
              report({ kind: 'hash', hash: location.hash });
            });
            window.addEventListener('scroll', () => {
              report({ kind: 'scroll', scrollY: window.scrollY });
            });
          </script>
        </body></html>`);
      return;
    }

    if (u.pathname === '/normal-ext') {
      const subUrl = subframePort ? `http://127.0.0.1:${subframePort}/` : 'about:blank';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Normal External Tab</title></head>
        <body style="margin:0;padding:20px;font-family:sans-serif;background:#fff;">
          <h1 id="ext-title">NORMAL_EXT_TAB_OK</h1>
          <button id="open-popup-btn" type="button" style="padding:10px 16px;background:#2563eb;color:#fff;border:0;">Open Popup</button>
          <iframe id="ext-cross-iframe" src="${subUrl}" style="display:block;margin-top:16px;width:280px;height:80px;border:1px solid #94a3b8;"></iframe>
          <script>
            const report = (p) => fetch('/report', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(p) }).catch(() => {});
            document.getElementById('open-popup-btn').addEventListener('click', () => {
              const w = window.open('/popup-landing', '_blank', 'width=320,height=240');
              report({ kind: 'normal-ext-popup', opened: Boolean(w) });
            });
            document.getElementById('ext-cross-iframe').addEventListener('load', () => {
              report({ kind: 'normal-ext-subframe', loaded: true });
            });
          </script>
        </body></html>`);
      return;
    }

    if (u.pathname === '/popup-landing') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Popup Landing</title></head>
        <body><p id="popup-ok">POPUP_LANDING_OK</p>
        <script>fetch('/report', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'popup-landing-hit' }) }).catch(()=>{});</script>
        </body></html>`);
      return;
    }

    if (u.pathname === '/after-escape') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>After Escape Target</title></head>
        <body style="margin:0;padding:24px;font-family:sans-serif;background:#ecfdf5;">
          <h1 id="escaped-title">AFTER_ESCAPE_DEFAULT_CTX_OK</h1>
          <button id="test-restored-popup" type="button" style="padding:10px 16px;background:#10b981;color:#fff;border:0;">Test Restored Capabilities</button>
          <script>
            const report = (p) => fetch('/report', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(p) }).catch(() => {});
            const hasRtc = typeof window.RTCPeerConnection === 'function';
            const hasSw = Boolean(navigator.serviceWorker);
            report({ kind: 'after-escape-loaded', hasRtc, hasSw });
            document.getElementById('test-restored-popup').addEventListener('click', () => {
              const w = window.open('/popup-landing', '_blank');
              report({ kind: 'after-escape-popup', opened: Boolean(w), hasRtc, hasSw });
            });
          </script>
        </body></html>`);
      return;
    }

    if (u.pathname === '/same-origin-sub') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Same Origin Subframe</title></head>
        <body style="margin:0;padding:0;background:#ffffff;overflow:hidden;">
          <input id="sub-pwd" type="password" value="SAME_ORIGIN_SUB_PWD_SECRET"
            style="position:absolute;left:12px;top:12px;width:160px;height:36px;background:#ff0000;color:#ff0000;border:0;outline:0;" />
        </body></html>`);
      return;
    }

    if (u.pathname === '/mask-lab') {
      const subCrossUrl = subframePort ? `http://127.0.0.1:${subframePort}/cross-red` : 'about:blank';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>R347 HiDPI Mask Lab</title>
        <style>
          * { box-sizing: border-box; }
          body { margin: 0; padding: 0; font-family: sans-serif; background: #ffffff; height: 2200px; }
          #bulk-nodes { position: absolute; left: 0; top: 0; width: 10px; height: 550px; overflow: hidden; opacity: 0.05; }
          #mask-stage { position: absolute; left: 0; top: 600px; width: 760px; height: 520px; background: #ffffff; }
          #near-pwd-btn {
            position: absolute; left: 32px; top: 24px; width: 180px; height: 48px;
            background: #2563eb; color: #ffffff; border: 0; border-radius: 6px; font-size: 15px;
          }
          #mask-svg {
            position: absolute; left: 240px; top: 24px; width: 120px; height: 48px;
          }
          #main-pwd {
            position: absolute; left: 32px; top: 96px; width: 200px; height: 40px;
            background: #ff0000; color: #ff0000; border: 0; outline: 0; padding: 0;
          }
          #same-origin-sub {
            position: absolute; left: 32px; top: 164px; width: 220px; height: 76px;
            border: 6px solid #1e293b; background: #ffffff;
          }
          #open-shadow-host {
            position: absolute; left: 32px; top: 264px; width: 220px; height: 52px; background: #ffffff;
          }
          #closed-shadow-host {
            position: absolute; left: 290px; top: 96px; width: 220px; height: 52px; background: #ff0000;
          }
          #cross-origin-sub {
            position: absolute; left: 290px; top: 176px; width: 220px; height: 76px; border: 0; background: #ff0000;
          }
        </style></head>
        <body>
          <div id="bulk-nodes"></div>
          <div id="mask-stage">
            <button id="near-pwd-btn" class="safe-action-btn" type="button">Safe Near Button</button>
            <svg id="mask-svg" viewBox="0 0 120 48" xmlns="http://www.w3.org/2000/svg">
              <rect id="mask-svg-rect" class="svg-icon-rect highlight-box" x="4" y="4" width="112" height="40" rx="6" fill="#0ea5e9"/>
            </svg>
            <input id="main-pwd" type="password" value="MAIN_FRAME_PWD_SECRET" />
            <iframe id="same-origin-sub" src="/same-origin-sub"></iframe>
            <div id="open-shadow-host"></div>
            <div id="closed-shadow-host"></div>
            <iframe id="cross-origin-sub" src="${subCrossUrl}"></iframe>
          </div>
          <script>
            // 构造 5,000 个常规 DOM 节点（远低于 30,000 预检阈值，验证常规大页正常产出遮罩图不误拒）
            const frag = document.createDocumentFragment();
            for (let i = 0; i < 5000; i += 1) {
              const s = document.createElement('span');
              s.textContent = '.';
              frag.appendChild(s);
            }
            document.getElementById('bulk-nodes').appendChild(frag);

            const openSr = document.getElementById('open-shadow-host').attachShadow({ mode: 'open' });
            openSr.innerHTML = '<input id="open-sh-pwd" type="password" value="OPEN_SHADOW_PWD" style="width:200px;height:40px;background:#ff0000;color:#ff0000;border:0;" />';

            const closedSr = document.getElementById('closed-shadow-host').attachShadow({ mode: 'closed' });
            closedSr.innerHTML = '<input id="closed-sh-pwd" type="password" value="CLOSED_SHADOW_PWD" style="width:200px;height:40px;background:#ff0000;color:#ff0000;border:0;" />';
          </script>
        </body></html>`);
      return;
    }

    if (u.pathname === '/huge-dom-31k') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>R347 Huge DOM 31k</title></head>
        <body style="margin:0;padding:16px;background:#fff;">
          <button id="huge-btn" type="button" style="padding:10px 18px;background:#2563eb;color:#fff;border:0;">Huge DOM Button</button>
          <input id="huge-pwd" type="password" value="HUGE_DOM_SECRET_PWD" style="margin-left:12px;background:#ff0000;" />
          <div id="pool"></div>
          <script>
            const frag = document.createDocumentFragment();
            for (let i = 0; i < 31200; i += 1) {
              const d = document.createElement('span');
              frag.appendChild(d);
            }
            document.getElementById('pool').appendChild(frag);
          </script>
        </body></html>`);
      return;
    }

    if (u.pathname === '/many-sensitive-2100') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>R347 Many Sensitive 2100</title></head>
        <body style="margin:0;padding:16px;background:#fff;">
          <button id="many-sens-btn" type="button" style="padding:10px 18px;background:#2563eb;color:#fff;border:0;">Many Sensitive Button</button>
          <div id="sens-pool"></div>
          <script>
            const frag = document.createDocumentFragment();
            for (let i = 0; i < 2100; i += 1) {
              const inp = document.createElement('input');
              inp.type = 'password';
              inp.value = 'SECRET_' + i;
              inp.style.width = '8px';
              inp.style.height = '8px';
              frag.appendChild(inp);
            }
            document.getElementById('sens-pool').appendChild(frag);
          </script>
        </body></html>`);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

  return {
    port,
    subframePort,
    trapPort,
    baseURL: `http://127.0.0.1:${port}`,
    appLocalhostURL: `http://app.localhost:${port}`,
    trapBaseURL: trapPort ? `http://127.0.0.1:${trapPort}` : null,
    requests,
    interactions,
    trapHits,
    clearEvents() {
      requests.length = 0;
      interactions.length = 0;
      trapHits.length = 0;
    },
    async close() {
      if (trapServer) {
        trapServer.closeAllConnections?.();
        await new Promise((resolve) => trapServer.close(() => resolve()));
        releasePort(trapPort);
      }
      if (subframeServer) {
        subframeServer.closeAllConnections?.();
        await new Promise((resolve) => subframeServer.close(() => resolve()));
        releasePort(subframePort);
      }
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
      releasePort(port);
    },
  };
}
