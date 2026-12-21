// r253-pure-decode-tps 运行时辅助：隔离端口校验、公开 HTTP/SSE 封装、本地假 OpenAI 上游、Playwright 页面观测。
// 铁规：不导入任何 server/ 或 client/ 内部模块，仅通过公开 HTTP/SSE、旁路文件系统与浏览器 DOM 观测。
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { expect } from '@playwright/test';

const DENIED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function getRuntime() {
  const baseURL = process.env.BASE_URL;
  const backendURL = process.env.R253_BACKEND_URL || baseURL;
  if (!baseURL) throw new Error('ENVIRONMENT_BLOCKED: 请通过 run.sh 启动并设置 BASE_URL');
  for (const raw of [baseURL, backendURL]) {
    const u = new URL(raw);
    if (!['127.0.0.1', 'localhost', '::1'].includes(u.hostname)) {
      throw new Error(`ENVIRONMENT_BLOCKED: 仅允许回环地址，实际 ${u.hostname}`);
    }
    const p = Number(u.port || 80);
    if (DENIED_PORTS.has(p)) throw new Error(`ENVIRONMENT_BLOCKED: 拒绝受保护端口 ${p}`);
  }
  return {
    baseURL: baseURL.replace(/\/$/, ''),
    backendURL: backendURL.replace(/\/$/, ''),
  };
}

/** 调用隔离后端公开 HTTP 接口。返回 { status, json, text, headers }。 */
export async function api(method, urlPath, body, { timeoutMs = 30_000, useBackend = true } = {}) {
  const rt = getRuntime();
  const root = useBackend ? rt.backendURL : rt.baseURL;
  const init = { method, headers: {}, signal: AbortSignal.timeout(timeoutMs) };
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const res = await fetch(`${root}${urlPath}`, init);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, json, text, headers: res.headers };
}

export async function getHealth() {
  const r = await api('GET', '/api/health');
  expect(r.status, `GET /api/health 应返回 200: ${r.text.slice(0, 200)}`).toBe(200);
  return r.json;
}

export async function getMessages(sid, projectHash) {
  return api('GET', `/api/sessions/${encodeURIComponent(sid)}/messages?projectHash=${encodeURIComponent(projectHash)}`);
}

export async function deleteSession(sid, projectHash) {
  return api('DELETE', `/api/sessions/${encodeURIComponent(sid)}?projectHash=${encodeURIComponent(projectHash)}`);
}

export async function forkSession(body) {
  return api('POST', '/api/fork', body);
}

/** 启动一次聊天 POST /api/chat，返回 { status, json, text }（含 pid）。 */
export async function startChat({ sessionId, cwd, prompt, model = 'claude-sonnet-4-6', keepAlive = true, extra = {} }) {
  const health = await getHealth();
  return api('POST', '/api/chat', {
    prompt,
    sessionId,
    cwd,
    model,
    permissionMode: 'default',
    keepAlive,
    clientTurnId: `ct_${crypto.randomBytes(6).toString('hex')}`,
    serverEpoch: health.serverEpoch,
    messageUuid: crypto.randomUUID(),
    ...extra,
  });
}

export async function stopChat(pid) {
  return api('POST', `/api/chat/${encodeURIComponent(pid)}/stop`, {});
}

export async function queueChat({ sessionId, uuid = crypto.randomUUID(), content }) {
  return api('POST', '/api/chat/queue', { sessionId, uuid, content });
}

/**
 * 订阅 GET /api/chat/:pid/stream 直到收到 done（或满足 stopWhen 条件 / 超时）。
 * 返回按到达顺序排列的 JSON 事件数组。
 */
export async function readChatStream(pid, {
  timeoutMs = 30_000,
  waitAfterDoneMs = 200,
  expectedDoneCount = 1,
  onEvent = null,
} = {}) {
  const { backendURL } = getRuntime();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const events = [];
  let doneCount = 0;
  let lastDoneAt = 0;
  try {
    const res = await fetch(`${backendURL}/api/chat/${encodeURIComponent(pid)}/stream`, {
      signal: ctrl.signal,
      headers: { accept: 'text/event-stream' },
    });
    if (!res.ok) throw new Error(`SSE HTTP ${res.status}`);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let pendingRead = null;
    for (;;) {
      if (!pendingRead) pendingRead = reader.read();
      const race = await Promise.race([
        pendingRead.then((resRead) => ({ kind: 'read', resRead })),
        sleep(120).then(() => ({ kind: 'tick' })),
      ]);
      if (race.kind === 'tick') {
        if (doneCount >= expectedDoneCount && Date.now() - lastDoneAt >= waitAfterDoneMs) break;
        continue;
      }
      pendingRead = null;
      const { value, done } = race.resRead;
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let sep;
      while ((sep = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        const dataStr = frame.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n');
        if (!dataStr) continue;
        let ev;
        try { ev = JSON.parse(dataStr); } catch { continue; }
        events.push(ev);
        if (onEvent) onEvent(ev, events);
        if (ev.type === 'done') {
          doneCount += 1;
          lastDoneAt = Date.now();
        }
      }
      if (doneCount >= expectedDoneCount && Date.now() - lastDoneAt >= waitAfterDoneMs) break;
    }
  } catch (e) {
    if (e?.name !== 'AbortError') throw e;
  } finally {
    clearTimeout(timer);
    ctrl.abort();
  }
  return events;
}

/** 一步完成发消息 + 读完 SSE 流，返回 { chatRes, events, turnMetricsEvents, lastTurnMetrics }。 */
export async function runChatTurn(opts, streamOpts = {}) {
  const chatRes = await startChat(opts);
  expect(chatRes.status, `POST /api/chat 应返回 200: ${chatRes.text.slice(0, 300)}`).toBe(200);
  expect(chatRes.json?.pid, 'POST /api/chat 应返回 pid').toBeTruthy();
  const events = await readChatStream(chatRes.json.pid, streamOpts);
  const turnMetricsEvents = events.filter((e) => e && e.type === 'turn_metrics');
  return {
    chatRes,
    events,
    turnMetricsEvents,
    lastTurnMetrics: turnMetricsEvents.length ? turnMetricsEvents[turnMetricsEvents.length - 1] : null,
  };
}

/** 断言单个 turnMetrics 事件满足全部 9 字段契约结构。 */
export function expectTurnMetricsShape(tm, label = 'turnMetrics') {
  expect(tm, `${label} 不应为空`).toBeTruthy();
  const keys = ['tps', 'mode', 'ttftMs', 'streamingMs', 'apiDurationMs', 'turnDurationMs', 'outputTokens', 'stepCount', 'bufferedCount'];
  for (const k of keys) {
    expect(Object.prototype.hasOwnProperty.call(tm, k), `${label} 应包含字段 ${k}`).toBe(true);
  }
  expect(typeof tm.tps === 'number' && Number.isFinite(tm.tps) && tm.tps > 0, `${label}.tps 应为正有限数，实际 ${tm.tps}`).toBe(true);
  expect(['stream', 'whole'], `${label}.mode 应为 stream 或 whole`).toContain(tm.mode);
  expect(Number.isInteger(tm.apiDurationMs) && tm.apiDurationMs >= 0, `${label}.apiDurationMs 应为非负整数`).toBe(true);
  expect(tm.turnDurationMs === null || (Number.isInteger(tm.turnDurationMs) && tm.turnDurationMs >= 0), `${label}.turnDurationMs 应为 null 或非负整数`).toBe(true);
  expect(Number.isInteger(tm.outputTokens) && tm.outputTokens > 0, `${label}.outputTokens 应为正整数`).toBe(true);
  expect(Number.isInteger(tm.stepCount) && tm.stepCount >= 1, `${label}.stepCount 应为正整数`).toBe(true);
  expect(Number.isInteger(tm.bufferedCount) && tm.bufferedCount >= 0, `${label}.bufferedCount 应为非负整数`).toBe(true);
  if (tm.mode === 'stream') {
    expect(Number.isInteger(tm.streamingMs) && tm.streamingMs > 0, `${label}.streamingMs 在 stream 模式应为正整数`).toBe(true);
  } else {
    expect(tm.streamingMs, `${label}.streamingMs 在 whole 模式应为 null`).toBeNull();
  }
}

/** 断言所有返回 turn 对象都不暴露以 _ 开头的内部临时字段。 */
export function expectNoPrivateFields(messages, label = 'messages') {
  for (const m of messages || []) {
    if (!m || typeof m !== 'object') continue;
    const priv = Object.keys(m).filter((k) => k.startsWith('_'));
    expect(priv, `${label} 不应暴露以 _ 开头的内部字段`).toEqual([]);
  }
}

/** 获取当前官方 provider id（用于切到 OpenAI 后恢复）。 */
export async function getCurrentProviderId() {
  const r = await api('GET', '/api/providers');
  expect(r.status, `GET /api/providers 应返回 200: ${r.text.slice(0, 200)}`).toBe(200);
  const all = [
    ...(r.json?.providers || []),
    ...(r.json?.customProviders || []),
    ...(r.json?.openaiProviders || []),
  ];
  const cur = all.find((p) => p && p.isCurrent);
  if (cur?.id) return cur.id;
  const builtin = all.find((p) => p && p.id === 'builtin-official')
    || all.find((p) => p && p.isBuiltin && p.id);
  return builtin ? builtin.id : 'builtin-official';
}

/**
 * 通过隔离后端公开 HTTP 接口注册并切换至进程内 OpenAI 兼容代理，执行 fn 后切回原 provider。
 * 同时校验隔离 HOME 下的 ~/.claude/settings.json 已将 ANTHROPIC_BASE_URL 指向 run.sh 分配的隔离代理端口（绝不碰 8788/8798）。
 */
export async function withIsolatedOpenAIProvider({
  upstreamBaseURL,
  model = 'r253-oa-model',
  name = 'R253 OpenAI Test',
  apiKey = 'sk-fake-r253-oa',
}, fn) {
  const prevProviderId = await getCurrentProviderId();
  const expectedProxyURL = (
    process.env.R253_OA_PROXY_URL
    || (process.env.R253_OA_PROXY_PORT ? `http://127.0.0.1:${process.env.R253_OA_PROXY_PORT}` : '')
  ).replace(/\/+$/, '');
  expect(expectedProxyURL, 'run.sh 应设置 R253_OA_PROXY_URL / R253_OA_PROXY_PORT').toBeTruthy();

  const createRes = await api('POST', '/api/custom-providers', {
    name,
    type: 'openai',
    baseURL: upstreamBaseURL,
    apiKey,
    models: [model],
  });
  expect([200, 201], `POST /api/custom-providers 应成功: HTTP ${createRes.status} ${createRes.text.slice(0, 300)}`).toContain(createRes.status);
  const providerId = createRes.json?.id || createRes.json?.provider?.id;
  expect(providerId, `POST /api/custom-providers 应返回 id: ${createRes.text.slice(0, 300)}`).toBeTruthy();

  let bodyErr = null;
  try {
    const switchRes = await api('POST', '/api/provider/switch', { id: providerId, model });
    expect(switchRes.status, `POST /api/provider/switch 应返回 200: HTTP ${switchRes.status} ${switchRes.text.slice(0, 300)}`).toBe(200);

    const home = process.env.R253_HOME;
    expect(home, 'run.sh 应设置 R253_HOME').toBeTruthy();
    const settingsPath = path.join(home, '.claude', 'settings.json');
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    const actualBase = String(settings?.env?.ANTHROPIC_BASE_URL || '').replace(/\/+$/, '');
    expect(actualBase, `切换 OpenAI provider 后 settings.json 应写入隔离代理地址 ${expectedProxyURL}（实际 ${actualBase}）`).toBe(expectedProxyURL);
    const actualPort = Number(new URL(actualBase).port || 80);
    expect(DENIED_PORTS.has(actualPort), `代理端口不得落入受保护端口（实际 ${actualPort}）`).toBe(false);

    return await fn({ providerId, proxyURL: actualBase });
  } catch (err) {
    bodyErr = err;
    throw err;
  } finally {
    const restoreRes = await api('POST', '/api/provider/switch', { id: prevProviderId })
      .catch((e) => ({ status: 0, text: String(e) }));
    await api('DELETE', `/api/custom-providers/${encodeURIComponent(providerId)}`).catch(() => {});
    if (!bodyErr) {
      expect(
        restoreRes.status,
        `切回原 provider (${prevProviderId}) 应返回 200: HTTP ${restoreRes.status} ${(restoreRes.text || '').slice(0, 200)}`,
      ).toBe(200);
    }
  }
}

/** 启动本地假 OpenAI 兼容上游（默认监听 run.sh 分配的 R253_OA_UPSTREAM_PORT 空闲端口，绝不碰受保护端口）。 */
export async function startMockOpenAIUpstream(handler, listenPort = Number(process.env.R253_OA_UPSTREAM_PORT || 0)) {
  if (listenPort && DENIED_PORTS.has(listenPort)) {
    throw new Error(`ENVIRONMENT_BLOCKED: 假上游拒绝受保护端口 ${listenPort}`);
  }
  const requests = [];
  let fn = handler;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try { json = JSON.parse(body); } catch { /* 忽略 */ }
      const rec = { method: req.method, url: req.url, headers: req.headers, body, json, at: Date.now() };
      requests.push(rec);
      try {
        await fn(req, res, rec);
      } catch (e) {
        try { res.writeHead(500); res.end(String(e)); } catch { /* 忽略 */ }
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, '127.0.0.1', resolve);
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    port,
    baseURL: `http://127.0.0.1:${port}/v1`,
    requests,
    setHandler(next) { fn = next; },
    async close() {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(() => r()));
    },
  };
}

export const oaSseChunk = (model, delta, finishReason = null, extra = {}) => `data: ${JSON.stringify({
  id: 'chatcmpl-r253',
  object: 'chat.completion.chunk',
  created: Math.floor(Date.now() / 1000),
  model,
  choices: [{ index: 0, delta, finish_reason: finishReason }],
  ...extra,
})}\n\n`;

// ───────────────────────── Playwright 页面导航与观测 ─────────────────────────
const OVERLAY_DISMISS = ['关闭指引', '跳过', '稍后', '知道了'];

export async function dismissOverlays(page) {
  for (const name of OVERLAY_DISMISS) {
    const b = page.getByRole('button', { name, exact: true });
    if ((await b.count()) && (await b.first().isVisible().catch(() => false))) {
      await b.first().click().catch(() => {});
      await page.waitForTimeout(120);
    }
  }
}

/** 打开应用；可选安装 SSE 事件探针（仅包装 window.EventSource / window.fetch 读取公开 SSE 流中的 turn_metrics）。 */
export async function openApp(page, { captureSse = false } = {}) {
  await page.addInitScript((wantCapture) => {
    try { localStorage.setItem('cgui-tour-seen', '1'); } catch { /* 忽略 */ }
    if (!wantCapture) return;
    window.__r253SseEvents = [];
    const pushLine = (raw) => {
      try {
        const obj = JSON.parse(raw);
        if (obj && obj.type) window.__r253SseEvents.push(obj);
      } catch { /* 非 JSON */ }
    };
    const OrigES = window.EventSource;
    if (OrigES) {
      window.EventSource = class extends OrigES {
        constructor(...args) {
          super(...args);
          this.addEventListener('message', (e) => pushLine(e.data));
        }
      };
    }
    const origFetch = window.fetch;
    if (origFetch) {
      window.fetch = async (...args) => {
        const res = await origFetch(...args);
        const url = typeof args[0] === 'string' ? args[0] : (args[0]?.url || '');
        if (url.includes('/api/chat/') && url.includes('/stream') && res.body) {
          try {
            const clone = res.clone();
            const reader = clone.body.getReader();
            const dec = new TextDecoder();
            let buf = '';
            (async () => {
              for (;;) {
                const { value, done } = await reader.read();
                if (done) break;
                buf += dec.decode(value, { stream: true });
                let i;
                while ((i = buf.indexOf('\n\n')) >= 0) {
                  const frame = buf.slice(0, i);
                  buf = buf.slice(i + 2);
                  const d = frame.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n');
                  if (d) pushLine(d);
                }
              }
            })().catch(() => {});
          } catch { /* 忽略 */ }
        }
        return res;
      };
    }
  }, captureSse);

  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await dismissOverlays(page);
  await expect(page.locator('[data-cgui="panel-dock"]')).toBeVisible({ timeout: 60_000 });
}

export async function reloadApp(page) {
  await page.reload({ waitUntil: 'domcontentloaded' });
  await dismissOverlays(page);
  await expect(page.locator('[data-cgui="panel-dock"]')).toBeVisible({ timeout: 60_000 });
}

export async function openSessionInUI(page, ctx, expectedReply = null) {
  const pr = page.locator('[data-cgui="project-row"]').filter({ hasText: ctx.workspaceName }).first();
  await expect(pr, `侧栏应出现工作区 ${ctx.workspaceName}`).toBeVisible({ timeout: 30_000 });
  // 先收起其他展开的项目，保证本工作区的 session-row 就是页面里的第一个
  const others = page.locator('[data-cgui="project-row"][aria-expanded="true"]').filter({ hasNotText: ctx.workspaceName });
  for (let i = await others.count(); i > 0; i -= 1) {
    await others.first().click().catch(() => {});
  }
  if ((await pr.getAttribute('aria-expanded')) !== 'true') {
    await pr.click();
  }
  const rows = page.locator('[data-cgui="session-row"]');
  await expect(rows.first(), '展开工作区后应出现会话行').toBeVisible({ timeout: 15_000 });
  await rows.first().click({ timeout: 8_000 });
  const needle = expectedReply || ctx.reply;
  if (needle) {
    await expect(page.locator('[data-cgui="message-list"]').first(), `会话区应包含 ${needle}`).toContainText(needle, { timeout: 25_000 });
  }
}

export async function sendUiMessage(page, text) {
  const box = page.getByPlaceholder(/输入消息|开始一个新会话|发消息|问点什么/).or(page.locator('textarea')).last();
  await expect(box, '页面应有可用输入框').toBeVisible({ timeout: 15_000 });
  await box.fill(text);
  await box.press('Enter');
}

export const stopBtn = (page) => page.locator('[data-cgui="stop-btn"]');
export const usageLines = (page) => page.locator('[data-cgui="usage-line"]');
export const usageTokRates = (page) => page.locator('[data-testid="usage-tok-rate"]');
export const liveTokRate = (page) => page.locator('[data-testid="live-tok-rate"]');

export async function readUsageLineSnapshot(page, index = -1) {
  return page.evaluate((idx) => {
    const lines = [...document.querySelectorAll('[data-cgui="usage-line"]')];
    if (!lines.length) return null;
    const el = idx < 0 ? lines[lines.length + idx] : lines[idx];
    if (!el) return null;
    const badge = el.querySelector('[data-testid="usage-tok-rate"]');
    return {
      count: lines.length,
      lineText: (el.innerText || '').replace(/\s+/g, ' ').trim(),
      lineTitle: el.getAttribute('title') || '',
      badgeText: badge ? (badge.textContent || '').trim() : null,
      badgeTitle: badge ? (badge.getAttribute('title') || '') : null,
    };
  }, index);
}
