import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const API_BASE = process.env.R304_API_BASE;
const HOME_DIR = process.env.R304_HOME;
assert.ok(API_BASE && HOME_DIR, '缺少 R304_API_BASE / R304_HOME');

const FAKE_OPENAI_KEY = 'sk-r304-openai-stub-key';
const FAKE_ANTH_KEY = 'sk-r304-anthropic-stub-key';

async function api(method, url, body) {
  const res = await fetch(`${API_BASE}${url}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, text, json };
}

function startStubServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        port: addr.port,
        baseURL: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

let passed = 0;
let failed = 0;
async function runCase(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL ${name}: ${err.message}`);
  }
}

let seenOpenAIAuth = '';
const openaiStub = await startStubServer((req, res) => {
  if (req.url && /\/models(\?|$)/.test(req.url)) {
    seenOpenAIAuth = String(req.headers.authorization || '');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      object: 'list',
      data: [
        { id: 'r304-old-a' },
        { id: 'r304-old-b' },
        { id: 'r304-new-c' },
        { id: 'r304-new-d' },
      ],
    }));
    return;
  }
  res.writeHead(404);
  res.end('not found');
});

let seenAnthKey = '';
const anthStub = await startStubServer((req, res) => {
  if (req.url && /\/models(\?|$)/.test(req.url)) {
    seenAnthKey = String(req.headers['x-api-key'] || req.headers.authorization || '');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      data: [
        { id: 'r304-anth-1' },
        { id: 'r304-anth-2' },
      ],
    }));
    return;
  }
  res.writeHead(404);
  res.end('not found');
});

try {
  await runCase('T1 OpenAI 自定义 provider 经本机代理激活后，省略 id 调 /api/provider/fetch-models 仍拉取真实上游目录', async () => {
    const created = await api('POST', '/api/custom-providers', {
      name: 'R304 OpenAI Proxy',
      type: 'openai',
      baseURL: `${openaiStub.baseURL}/v1`,
      apiKey: FAKE_OPENAI_KEY,
      models: ['r304-old-a', 'r304-old-b'],
      contextWindow: 1_000_000,
    });
    assert.equal(created.status, 200, `创建失败: ${created.text}`);
    const pid = created.json?.id || created.json?.provider?.id;
    assert.ok(pid, '应返回 provider id');

    const sw = await api('POST', '/api/provider/switch', { id: pid });
    assert.equal(sw.status, 200, `切换失败: ${sw.text}`);

    const settings = JSON.parse(fs.readFileSync(path.join(HOME_DIR, '.claude', 'settings.json'), 'utf8'));
    assert.match(String(settings?.env?.ANTHROPIC_BASE_URL || ''), /127\.0\.0\.1/, '切到 OpenAI provider 后 settings.json 应指向本机回环代理');

    const fetched = await api('POST', '/api/provider/fetch-models', {});
    assert.equal(fetched.status, 200);
    assert.equal(fetched.json?.status, 'available', `期望 status=available，实际: ${fetched.text}`);
    assert.deepEqual([...(fetched.json?.models || [])].sort(), ['r304-new-c', 'r304-new-d', 'r304-old-a', 'r304-old-b']);
    assert.equal(seenOpenAIAuth, `Bearer ${FAKE_OPENAI_KEY}`, '应带真实 apiKey 探测上游');
  });

  await runCase('T2 Anthropic 第三方自定义 provider 经本机代理激活后，省略 id 调 /api/provider/fetch-models 仍拉取真实上游目录', async () => {
    const created = await api('POST', '/api/custom-providers', {
      name: 'R304 Anthropic Proxy',
      type: 'anthropic',
      baseURL: anthStub.baseURL,
      apiKey: FAKE_ANTH_KEY,
      models: ['r304-anth-1'],
    });
    assert.equal(created.status, 200, `创建失败: ${created.text}`);
    const pid = created.json?.id || created.json?.provider?.id;
    assert.ok(pid, '应返回 provider id');

    const sw = await api('POST', '/api/provider/switch', { id: pid });
    assert.equal(sw.status, 200, `切换失败: ${sw.text}`);

    const settings = JSON.parse(fs.readFileSync(path.join(HOME_DIR, '.claude', 'settings.json'), 'utf8'));
    assert.match(String(settings?.env?.ANTHROPIC_BASE_URL || ''), /127\.0\.0\.1/, '切到第三方 Anthropic provider 后 settings.json 应指向本机回环代理');

    const fetched = await api('POST', '/api/provider/fetch-models', {});
    assert.equal(fetched.status, 200);
    assert.equal(fetched.json?.status, 'available', `期望 status=available，实际: ${fetched.text}`);
    assert.deepEqual([...(fetched.json?.models || [])].sort(), ['r304-anth-1', 'r304-anth-2']);
    assert.ok(seenAnthKey.includes(FAKE_ANTH_KEY), '应带真实 Anthropic apiKey 探测上游');
  });

  await runCase('T3 回归：未知孤立 127.0.0.1 回环地址且无活跃 provider 映射时仍返回 MODELS_PROXY_UNSUPPORTED', async () => {
    for (const f of ['active-provider.json', 'openai-active.json', 'anthropic-active.json']) {
      try { fs.unlinkSync(path.join(HOME_DIR, '.claude-gui', f)); } catch {}
    }
    fs.writeFileSync(
      path.join(HOME_DIR, '.claude', 'settings.json'),
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' } }, null, 2),
    );
    const fetched = await api('POST', '/api/provider/fetch-models', {});
    assert.equal(fetched.status, 200);
    assert.equal(fetched.json?.status, 'unavailable', `期望 unavailable，实际: ${fetched.text}`);
    assert.equal(fetched.json?.code, 'MODELS_PROXY_UNSUPPORTED', `期望 MODELS_PROXY_UNSUPPORTED，实际: ${fetched.text}`);
  });
} finally {
  await openaiStub.close();
  await anthStub.close();
}

console.log(`check-api summary: passed=${passed} failed=${failed}`);
process.exit(failed > 0 ? 1 : 0);
