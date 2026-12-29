// r338 离线本地可控测试站点（仅绑定 127.0.0.1，端口来自 6741–6769）
// 为自动分流、实时画布交互、中文 IME、元素探测/脱敏、跨源 iframe 与 switch-mode Cookie 保留提供确定性目标页。
import http from 'node:http';
import { findFreePort, releasePort } from './harness.mjs';

export async function createTargetServer({ withSubframeServer = false } = {}) {
  const port = await findFreePort('127.0.0.1');
  let subframePort = null;
  let subframeServer = null;

  if (withSubframeServer) {
    subframePort = await findFreePort('127.0.0.1');
    subframeServer = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Cross Origin Subframe</title></head>
        <body style="margin:0;padding:12px;background:#fef3c7;font-family:sans-serif;">
          <p id="subframe-secret">IFRAME_INNER_SECRET_666</p>
          <input type="password" value="IFRAME_PWD_SECRET_555" />
        </body></html>`);
    });
    await new Promise((resolve, reject) => {
      subframeServer.once('error', reject);
      subframeServer.listen(subframePort, '127.0.0.1', resolve);
    });
  }

  const requests = [];
  const interactions = [];
  const echoedCookies = [];

  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    requests.push({
      method: req.method,
      path: u.pathname,
      query: u.search,
      cookie: req.headers.cookie || '',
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

    if (u.pathname === '/page-a') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>R338 Page A</title></head>
        <body style="margin:0;padding:24px;font-family:sans-serif;background:#ffffff;color:#111827;">
          <h1 id="heading-a">R338 Target Page A</h1>
          <p id="para-a">本地与受管分流测试段落 Alpha 内容。</p>
          <button id="btn-a" type="button" style="padding:10px 18px;font-size:16px;">Action Button A</button>
          <a id="link-b" href="/page-b" style="display:inline-block;margin-left:16px;">Go Page B</a>
        </body></html>`);
      return;
    }

    if (u.pathname === '/page-b') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>R338 Page B</title></head>
        <body style="margin:0;padding:24px;font-family:sans-serif;background:#f8fafc;color:#0f172a;">
          <h1 id="heading-b">R338 Target Page B</h1>
          <p id="para-b">测试段落 Beta 内容，用于多标签页与历史前进后退验证。</p>
        </body></html>`);
      return;
    }

    if (u.pathname === '/interactive') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>R338 Interactive Canvas Page</title>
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
          #select-para {
            position: absolute; left: 24px; top: 164px; width: 320px; height: 44px;
            font-size: 16px; line-height: 44px; background: #eef2ff; padding: 0 10px; margin: 0;
          }
          #pwd-input {
            position: absolute; left: 24px; top: 228px; width: 240px; height: 42px;
            font-size: 16px; padding: 6px 10px; border: 2px solid #dc2626;
          }
          #fixed-banner {
            position: fixed; right: 20px; top: 20px; width: 120px; height: 40px;
            background: #10b981; color: #fff; display: flex; align-items: center; justify-content: center;
          }
          #tall-spacer { height: 2600px; padding-top: 900px; }
          #bottom-anchor { margin-left: 40px; width: 220px; height: 48px; background: #f59e0b; color: #000; padding: 12px; }
        </style></head>
        <body>
          <button id="counter-btn" type="button">Click Count: 0</button>
          <input id="text-input" type="text" placeholder="Type here" />
          <p id="select-para">R338_SELECTABLE_TEXT_ALPHA_BRAVO</p>
          <input id="pwd-input" type="password" value="CANVAS_UI_SECRET_PWD_987" />
          <div id="fixed-banner">FIXED_TAG</div>
          <div id="tall-spacer">
            <div id="bottom-anchor">BOTTOM_ANCHOR_BLOCK</div>
          </div>
          <script>
            let count = 0;
            const report = (payload) => {
              fetch('/report', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }).catch(() => {});
            };
            const btn = document.getElementById('counter-btn');
            btn.addEventListener('click', () => {
              count += 1;
              btn.textContent = 'Click Count: ' + count;
              report({ kind: 'click', count });
            });
            const inp = document.getElementById('text-input');
            inp.addEventListener('input', () => {
              report({ kind: 'input', value: inp.value });
            });
            window.addEventListener('scroll', () => {
              report({ kind: 'scroll', scrollY: window.scrollY });
            });
          </script>
        </body></html>`);
      return;
    }

    if (u.pathname === '/inspect-lab') {
      const tamper = u.searchParams.get('tamper') === '1';
      const subUrl = subframePort ? `http://127.0.0.1:${subframePort}/` : 'about:blank';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>R338 Inspect Lab</title>
        <style>
          * { box-sizing: border-box; }
          body { margin: 0; padding: 0; font-family: sans-serif; height: 2200px; background: #fff; }
          #btn-normal { position: absolute; left: 40px; top: 40px; width: 160px; height: 48px; font-size: 16px; }
          #para-select { position: absolute; left: 40px; top: 110px; width: 380px; height: 40px; margin: 0; font-size: 18px; line-height: 40px; }
          #rot-el { position: absolute; left: 40px; top: 180px; width: 140px; height: 44px; background: #93c5fd; transform: rotate(25deg); }
          #fixed-el { position: fixed; left: 260px; top: 40px; width: 140px; height: 44px; background: #86efac; }
          #plain-input { position: absolute; left: 40px; top: 260px; width: 220px; height: 40px; }
          #pwd-wrapper { position: absolute; left: 40px; top: 320px; width: 260px; height: 70px; padding: 14px; background: #fee2e2; }
          #pwd-input { width: 220px; height: 36px; }
          #shadow-host { position: absolute; left: 40px; top: 410px; width: 260px; height: 60px; background: #fde68a; }
          #cross-iframe { position: absolute; left: 40px; top: 490px; width: 260px; height: 70px; border: 1px solid #999; }
          #contents-wrap { position: absolute; left: 340px; top: 180px; width: 140px; height: 44px; }
          #contents-node { display: contents; }
        </style></head>
        <body>
          <button id="btn-normal" type="button">Inspect Target Button</button>
          <p id="para-select">INSPECT_SELECTION_SNIPPET_OK</p>
          <div id="rot-el">Rotated Box</div>
          <div id="fixed-el">Fixed Box</div>
          <input id="plain-input" type="text" value="PLAIN_INPUT_SECRET_NEVER_LEAK" />
          <div id="pwd-wrapper">
            <span id="pwd-label">Wrapper Label</span>
            <input id="pwd-input" type="password" name="password" value="PWD_TOP_SECRET_999" />
          </div>
          <div id="shadow-host"></div>
          <iframe id="cross-iframe" src="${subUrl}"></iframe>
          <div id="contents-wrap"><span id="contents-node">Display Contents Text</span></div>
          <script>
            const host = document.getElementById('shadow-host');
            const sr = host.attachShadow({ mode: 'open' });
            sr.innerHTML = '<div style="padding:10px;"><input id="shadow-pwd" type="password" value="SHADOW_PWD_777" style="width:200px;height:36px;" /></div>';
            ${tamper ? `
              Element.prototype.getBoundingClientRect = () => ({ left: -9999, top: -9999, width: 0, height: 0, right: -9999, bottom: -9999 });
              Array.prototype.map = () => { throw new Error('tampered map'); };
            ` : ''}
          </script>
        </body></html>`);
      return;
    }

    if (u.pathname === '/cookie-page') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Set-Cookie': [
          'r338_persist=p_val_1; Path=/; Max-Age=3600',
          'r338_session=s_val_2; Path=/',
          'r338_http=h_val_3; Path=/; HttpOnly; SameSite=Lax',
          'r338_strict=st_val_4; Path=/; SameSite=Strict',
        ],
      });
      res.end(`<!doctype html><html><head><title>R338 Cookie Seed</title></head>
        <body>
          <h1>Cookie Seeded</h1>
          <script>
            try { localStorage.setItem('r338_ls', 'ls_preserved_ok'); } catch {}
          </script>
        </body></html>`);
      return;
    }

    if (u.pathname === '/echo-cookies') {
      const cookieHdr = String(req.headers.cookie || '');
      echoedCookies.push({ cookie: cookieHdr, at: Date.now() });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>R338 Echo Cookies</title></head>
        <body>
          <pre id="server-cookie">${cookieHdr.replace(/</g, '&lt;')}</pre>
          <pre id="client-ls"></pre>
          <script>
            const ls = localStorage.getItem('r338_ls') || '';
            document.getElementById('client-ls').textContent = ls;
            fetch('/report', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ kind: 'echo', cookie: ${JSON.stringify(cookieHdr)}, ls }),
            }).catch(() => {});
          </script>
        </body></html>`);
      return;
    }

    if (u.pathname === '/beforeunload-page') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>BeforeUnload Trap</title></head>
        <body>
          <h1>Trap Page</h1>
          <script>
            window.addEventListener('beforeunload', (e) => {
              e.preventDefault();
              e.returnValue = 'stay';
              return 'stay';
            });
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
    baseURL: `http://127.0.0.1:${port}`,
    appLocalhostURL: `http://app.localhost:${port}`,
    requests,
    interactions,
    echoedCookies,
    clearEvents() {
      requests.length = 0;
      interactions.length = 0;
      echoedCookies.length = 0;
    },
    async close() {
      if (subframeServer) {
        await new Promise((resolve) => subframeServer.close(() => resolve()));
        releasePort(subframePort);
      }
      await new Promise((resolve) => server.close(() => resolve()));
      releasePort(port);
    },
  };
}
