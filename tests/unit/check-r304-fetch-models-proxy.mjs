#!/usr/bin/env node
// r304 白盒单测: 经本机回环代理的第三方 provider 在省略 id 调用
// POST /api/provider/fetch-models 时反查真实上游目录，孤立回环保持 MODELS_PROXY_UNSUPPORTED，
// 且桌面端/手机端共享拉取+ModelPickModal 勾选写回接线完整。
// 隔离: HOME/USERPROFILE 指向 mktemp 目录；只用 OS 临时端口(listen(0))，不碰任何固定端口。
// Run: node tests/unit/check-r304-fetch-models-proxy.mjs
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const TMP_HOME = mkdtempSync(join(tmpdir(), 'cgui-r304-unit-'));
process.env.HOME = TMP_HOME;
process.env.USERPROFILE = TMP_HOME;

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLAUDE_DIR = join(TMP_HOME, '.claude');
const GUI_DIR = join(TMP_HOME, '.claude-gui');
const SETTINGS_FILE = join(CLAUDE_DIR, 'settings.json');
const ACTIVE_FILE = join(GUI_DIR, 'active-provider.json');
const OPENAI_ACTIVE_FILE = join(GUI_DIR, 'openai-active.json');
const ANTH_ACTIVE_FILE = join(GUI_DIR, 'anthropic-active.json');
const CUSTOM_FILE = join(GUI_DIR, 'custom-providers.json');
mkdirSync(CLAUDE_DIR, { recursive: true });
mkdirSync(GUI_DIR, { recursive: true });

let n = 0;
const ok = (v, m) => { assert.ok(v, m); n += 1; };
const eq = (a, b, m) => { assert.deepEqual(a, b, m); n += 1; };

function startStub(handler) {
  return new Promise((resolve, reject) => {
    const s = http.createServer(handler);
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      resolve({
        baseURL: `http://127.0.0.1:${port}`,
        close: () => {
          s.closeAllConnections?.();
          return new Promise((r) => s.close(() => r()));
        },
      });
    });
  });
}

let seenOpenAIAuth = '';
let openaiFailWithLeak = false;
const openaiStub = await startStub((req, res) => {
  if (req.url && /\/models(\?|$)/.test(req.url)) {
    seenOpenAIAuth = String(req.headers.authorization || '');
    if (openaiFailWithLeak) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `bad auth ${seenOpenAIAuth}` } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      object: 'list',
      data: [
        { id: 'r304-oa-1', context_length: 131072 },
        { id: 'r304-oa-2', max_context_length: 262144 },
      ],
    }));
    return;
  }
  res.writeHead(404);
  res.end('not found');
});

let seenAnthKey = '';
const anthStub = await startStub((req, res) => {
  if (req.url && /\/models(\?|$)/.test(req.url)) {
    seenAnthKey = String(req.headers['x-api-key'] || req.headers.authorization || '');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      data: [
        { id: 'r304-an-1' },
        { id: 'r304-an-2' },
      ],
    }));
    return;
  }
  res.writeHead(404);
  res.end('not found');
});

const express = (await import('express')).default;
const settingsRoutes = (await import('../../server/routes/settings.js')).default;

const app = express();
app.use(express.json());
app.use('/api', settingsRoutes);
const server = await new Promise((resolve, reject) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
  s.once('error', reject);
});
const BASE = `http://127.0.0.1:${server.address().port}`;

async function api(method, p, body) {
  const r = await fetch(`${BASE}${p}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, text, json };
}

const dropFile = (f) => { try { unlinkSync(f); } catch {} };

let failure = null;
try {
  const OA_KEY = 'sk-r304-unit-openai-secret-111111';
  const AN_KEY = 'sk-r304-unit-anth-secret-222222';

  const mkOA = await api('POST', '/api/custom-providers', {
    name: 'R304 Unit OpenAI',
    type: 'openai',
    baseURL: `${openaiStub.baseURL}/v1`,
    apiKey: OA_KEY,
    models: ['r304-oa-1'],
    contextWindow: 1_000_000,
    modelPrices: { 'r304-oa-1': { in: 2, out: 8 } },
  });
  eq(mkOA.status, 200, `创建 OpenAI provider 失败: ${mkOA.text}`);
  const oaId = mkOA.json.id;

  // 0. 核实仅更新 models 的 PUT 完整保留既有 contextWindow / modelPrices({in, out}) / apiKey
  {
    const put = await api('PUT', `/api/custom-providers/${oaId}`, {
      name: 'R304 Unit OpenAI',
      type: 'openai',
      baseURL: `${openaiStub.baseURL}/v1`,
      models: ['r304-oa-1', 'r304-oa-2'],
    });
    eq(put.status, 200, `PUT 更新 models 失败: ${put.text}`);
    const list = await api('GET', '/api/providers');
    const saved = (list.json?.customProviders || []).find((p) => p.id === oaId);
    eq(saved?.models, ['r304-oa-1', 'r304-oa-2'], 't0: models 已更新');
    eq(saved?.contextWindow, 1_000_000, 't0: contextWindow 完整保留');
    eq(saved?.modelPrices?.['r304-oa-1'], { in: 2, out: 8 }, 't0: modelPrices({in, out}) 完整保留');
    eq(saved?.hasKey, true, 't0: apiKey 完整保留');
  }

  const mkAN = await api('POST', '/api/custom-providers', {
    name: 'R304 Unit Anth',
    type: 'anthropic',
    baseURL: anthStub.baseURL,
    apiKey: AN_KEY,
    models: ['r304-an-1'],
  });
  eq(mkAN.status, 200, `创建 Anthropic provider 失败: ${mkAN.text}`);
  const anId = mkAN.json.id;

  // 1. OpenAI 回环代理 + active-provider.json → 反查上游成功并持久化 modelWindows
  {
    writeFileSync(SETTINGS_FILE, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8789' } }));
    writeFileSync(ACTIVE_FILE, JSON.stringify({ id: oaId }));
    dropFile(OPENAI_ACTIVE_FILE);
    dropFile(ANTH_ACTIVE_FILE);
    seenOpenAIAuth = '';

    const r = await api('POST', '/api/provider/fetch-models', {});
    eq(r.status, 200, 't1: HTTP 200');
    eq(r.json?.status, 'available', `t1: OpenAI 回环反查应 available(${r.text})`);
    eq([...(r.json?.models || [])].sort(), ['r304-oa-1', 'r304-oa-2'], 't1: 返回真实上游模型');
    eq(seenOpenAIAuth, `Bearer ${OA_KEY}`, 't1: 携带真实 apiKey 探测上游');

    // persistModelWindows 是 fire-and-forget，短暂轮询确认已用 resolvedActiveId 写入 modelWindows
    let savedWindows = null;
    for (let i = 0; i < 20; i += 1) {
      const list = JSON.parse(readFileSync(CUSTOM_FILE, 'utf8'));
      const row = list.find((p) => p.id === oaId);
      if (row?.modelWindows?.['r304-oa-1']) { savedWindows = row.modelWindows; break; }
      await new Promise((res) => setTimeout(res, 25));
    }
    eq(savedWindows?.['r304-oa-1'], 131072, 't1: modelWindows 通过 resolvedActiveId 持久化成功');
  }

  // 2. active-provider.json 缺失/损坏时兜底读 openai-active.json
  {
    writeFileSync(SETTINGS_FILE, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8798' } }));
    writeFileSync(ACTIVE_FILE, '{corrupt json');
    writeFileSync(OPENAI_ACTIVE_FILE, JSON.stringify({ providerId: oaId, name: 'R304 Unit OpenAI', models: ['r304-oa-1'] }));
    dropFile(ANTH_ACTIVE_FILE);
    seenOpenAIAuth = '';

    const r = await api('POST', '/api/provider/fetch-models', {});
    eq(r.status, 200, 't2: HTTP 200');
    eq(r.json?.status, 'available', `t2: 兜底 openai-active.json 应 available(${r.text})`);
    eq(seenOpenAIAuth, `Bearer ${OA_KEY}`, 't2: 兜底查到真实 apiKey');
  }

  // 3. Anthropic 第三方回环代理(含 localhost 形式) + 兜底 anthropic-active.json
  {
    writeFileSync(SETTINGS_FILE, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://localhost:8788' } }));
    dropFile(ACTIVE_FILE);
    dropFile(OPENAI_ACTIVE_FILE);
    writeFileSync(ANTH_ACTIVE_FILE, JSON.stringify({ providerId: anId, name: 'R304 Unit Anth', baseURL: anthStub.baseURL, models: ['r304-an-1'] }));
    seenAnthKey = '';

    const r = await api('POST', '/api/provider/fetch-models', {});
    eq(r.status, 200, 't3: HTTP 200');
    eq(r.json?.status, 'available', `t3: localhost 回环 + anthropic-active.json 应 available(${r.text})`);
    eq([...(r.json?.models || [])].sort(), ['r304-an-1', 'r304-an-2'], 't3: 返回真实 Anthropic 上游模型');
    ok(seenAnthKey.includes(AN_KEY), 't3: 携带真实 Anthropic apiKey');
  }

  // 4. 安全脱敏：回环反查上游 401 回显 Key 时必须 redact，绝不泄露明文 apiKey
  {
    openaiFailWithLeak = true;
    writeFileSync(SETTINGS_FILE, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8789' } }));
    writeFileSync(ACTIVE_FILE, JSON.stringify({ id: oaId }));
    dropFile(OPENAI_ACTIVE_FILE);
    dropFile(ANTH_ACTIVE_FILE);

    const r = await api('POST', '/api/provider/fetch-models', {});
    openaiFailWithLeak = false;
    eq(r.status, 200, 't4: 上游 401 走可观察状态 HTTP 200');
    eq(r.json?.status, 'unavailable', 't4: 状态 unavailable');
    ok(!r.text.includes(OA_KEY), `t4: 响应绝不含明文 apiKey(${r.text})`);
    ok(r.text.includes('***'), `t4: 响应应含打码 ***(${r.text})`);
  }

  // 5. 回归：孤立回环地址（无活跃映射，以及 active-provider 残留 builtin-official）仍返回 MODELS_PROXY_UNSUPPORTED
  {
    dropFile(ACTIVE_FILE);
    dropFile(OPENAI_ACTIVE_FILE);
    dropFile(ANTH_ACTIVE_FILE);
    writeFileSync(SETTINGS_FILE, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' } }));
    const r1 = await api('POST', '/api/provider/fetch-models', {});
    eq(r1.status, 200, 't5a: HTTP 200');
    eq(r1.json?.status, 'unavailable', 't5a: unavailable');
    eq(r1.json?.code, 'MODELS_PROXY_UNSUPPORTED', `t5a: 孤立回环保持 MODELS_PROXY_UNSUPPORTED(${r1.text})`);

    // active-provider 指向官方但 settings.json 是孤立回环 → 不误查官方目录
    writeFileSync(ACTIVE_FILE, JSON.stringify({ id: 'builtin-official' }));
    const r2 = await api('POST', '/api/provider/fetch-models', {});
    eq(r2.status, 200, 't5b: HTTP 200');
    eq(r2.json?.code, 'MODELS_PROXY_UNSUPPORTED', `t5b: 回环地址下 official 不冒充上游(${r2.text})`);
  }

  // 6. 前端静态接线核验（桌面端与手机端共用拉取/勾选写回 + 手机 Provider 列表缓存同步）
  {
    const sel = readFileSync(join(REPO, 'client/src/components/SessionSelectors.jsx'), 'utf8');
    const appSrc = readFileSync(join(REPO, 'client/src/App.jsx'), 'utf8');

    ok(sel.includes('export function useModelCatalog('), 't6: SessionSelectors 导出 useModelCatalog');
    ok(sel.includes('export async function fetchProviderModelCandidates('), 't6: SessionSelectors 导出 fetchProviderModelCandidates');
    ok(sel.includes('export async function savePickedProviderModels('), 't6: SessionSelectors 导出 savePickedProviderModels');
    assert.match(sel, /JSON\.stringify\(curId \? \{ id: curId \} : \{\}\)/, 't6: loadModelCatalog 自动预拉携带 curProv.id（未知时 {}）');
    n += 1;
    assert.match(sel, /const reqBody = prov\?\.id \? \{ id: prov\.id \} : \{\};/, 't6: fetchProviderModelCandidates 携带 prov.id（未知时 {}）');
    n += 1;

    const mobModelIdx = appSrc.indexOf('function MobileModelPage(');
    ok(mobModelIdx > 0, 't6: App.jsx 存在 MobileModelPage');
    const mobModelBlock = appSrc.slice(mobModelIdx, appSrc.indexOf('function MobileEffortPage(', mobModelIdx));
    ok(mobModelBlock.includes('useModelCatalog()'), 't6: MobileModelPage 复用 useModelCatalog');
    ok(mobModelBlock.includes('fetchProviderModelCandidates('), 't6: MobileModelPage 复用 fetchProviderModelCandidates');
    ok(mobModelBlock.includes('savePickedProviderModels('), 't6: MobileModelPage 复用 savePickedProviderModels');
    ok(mobModelBlock.includes('<ModelPickModal'), 't6: MobileModelPage 弹出 ModelPickModal');
    ok(!/window\.(confirm|alert)\s*\(/.test(mobModelBlock), 't6: MobileModelPage 不使用原生 confirm/alert');

    const mobProvIdx = appSrc.indexOf('function MobileProviderPage(');
    ok(mobProvIdx > 0, 't6: App.jsx 存在 MobileProviderPage');
    const mobProvBlock = appSrc.slice(mobProvIdx, appSrc.indexOf('function MobileAppearancePage(', mobProvIdx));
    ok(mobProvBlock.includes("addEventListener('cgui:provider-change'"), 't6: MobileProviderPage 监听 cgui:provider-change 避免缓存失步');
  }
} catch (err) {
  failure = err;
} finally {
  server.closeAllConnections?.();
  server.close();
  await new Promise((r) => server.once('close', r));
  await openaiStub.close();
  await anthStub.close();
  rmSync(TMP_HOME, { recursive: true, force: true });
}
if (failure) throw failure;

console.log(`✓ check-r304-fetch-models-proxy: ${n} 条断言全部通过`);
