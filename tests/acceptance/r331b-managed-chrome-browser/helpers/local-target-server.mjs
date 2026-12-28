// r331b 本地可控测试目标 HTTP 服务器（仅绑定 127.0.0.1，端口严格分配自 6711–6739）
// 为浏览器导航、SSRF 重定向/iframe/子资源、敏感控件脱敏、文本清洗与慢页超时提供确定性离线目标页。
import http from 'node:http';

export async function createLocalTargetServer({ port, appPort, protectedPort = 6677 }) {
  const requests = [];
  const activeSlowResponses = new Set();

  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    requests.push({ method: req.method, path: u.pathname, query: u.search, at: Date.now() });

    if (u.pathname === '/page-a') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>R331B Page A</title></head><body>
        <h1 id="heading-a">R331B Target Page A</h1>
        <p id="para-a">可划选测试正文段落 Alpha 内容。</p>
        <a id="to-b" href="/page-b">Go to B</a>
      </body></html>`);
      return;
    }

    if (u.pathname === '/page-b') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>R331B Page B</title></head><body>
        <h1 id="heading-b">R331B Target Page B</h1>
        <p id="para-b">页面 Beta 内容，用于验证历史前进后退与 staleUrl。</p>
      </body></html>`);
      return;
    }

    if (u.pathname === '/dirty-title') {
      const longTitle = `脏标题\u200b零宽\u202e反转\x07控制\u2028换行${'A'.repeat(240)}`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>${longTitle}</title></head><body>
        <p>文本清洗测试页</p>
      </body></html>`);
      return;
    }

    if (u.pathname === '/sensitive-form') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Sensitive Form Page</title></head><body>
        <main>
          <p id="safe-text">普通可见段落文本</p>
          <input id="pwd-field" type="password" name="password" value="R331B_SUPER_SECRET_PWD_123" />
          <input id="hid-field" type="hidden" name="csrf_secret" value="R331B_HIDDEN_CSRF_456" />
          <input id="otp-field" type="text" name="otp_code" autocomplete="one-time-code" value="R331B_OTP_789012" />
          <input id="key-field" type="text" name="api_secret_key" placeholder="密钥" value="R331B_APIKEY_SECRET" />
          <select id="sel-field" name="secret_role"><option value="R331B_SELECT_VAL" selected>Admin</option></select>
        </main>
      </body></html>`);
      return;
    }

    if (u.pathname === '/ssrf-subframe') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Parent With Malicious Subframe</title></head><body>
        <h1 id="parent-ok">PARENT_PAGE_ALIVE</h1>
        <iframe id="evil-frame-meta" src="http://169.254.169.254/latest/meta-data/"></iframe>
        <iframe id="evil-frame-self" src="http://127.0.0.1:${appPort || protectedPort}/api/health"></iframe>
        <img id="evil-img" src="http://127.0.0.1:${protectedPort}/api/health" alt="probe" />
        <img id="ok-img" src="/ok-pixel.svg" alt="ok" />
      </body></html>`);
      return;
    }

    if (u.pathname === '/ok-pixel.svg') {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
      res.end('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="#3a8"/></svg>');
      return;
    }

    if (u.pathname === '/redirect-meta') {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
      return;
    }

    if (u.pathname === '/redirect-self') {
      res.writeHead(302, { Location: `http://127.0.0.1:${appPort || protectedPort}/api/health` });
      res.end();
      return;
    }

    if (u.pathname === '/redirect-bad-scheme') {
      res.writeHead(302, { Location: 'file:///etc/passwd' });
      res.end();
      return;
    }

    if (u.pathname === '/slow-hang') {
      // 保持挂起超过 15s 以触发 504 MB_NAVIGATE_TIMEOUT
      activeSlowResponses.add(res);
      res.on('close', () => activeSlowResponses.delete(res));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

  return {
    port,
    baseURL: `http://127.0.0.1:${port}`,
    requests,
    clearRequests() { requests.length = 0; },
    async close() {
      for (const r of activeSlowResponses) {
        try { r.destroy(); } catch { /* ignore */ }
      }
      activeSlowResponses.clear();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
