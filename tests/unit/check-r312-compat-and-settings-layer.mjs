#!/usr/bin/env node
// r312 白盒单测：
// 1. chatCompatKey 对 denyInsteadOfPrompting 与 disableResponseCompression 的开关不变性与键值区分；
// 2. writeSessionSettingsLayer 三层（acw / mcpjsonLayer / permissionsLayer）合并、permissions 字段不互相覆盖及失败闭合；
// 3. anthropic-proxy / openai-proxy 在关闭开关时的默认行为与入站 Accept-Encoding: identity 透传。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r312-unit-')));
const HOME = path.join(ROOT, 'home');
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
delete process.env.CLAUDE_CONFIG_DIR;
fs.mkdirSync(path.join(HOME, '.claude'), { recursive: true });
fs.mkdirSync(path.join(HOME, '.claude-gui'), { recursive: true });

const { chatCompatKey, withMcpWsEpoch, writeSessionSettingsLayer } = await import('../../server/routes/chat.js');
const { cleanChildEnv } = await import('../../server/utils/child-env.js');
const { startOpenAIProxy, stopOpenAIProxy, setOpenAIUpstream } = await import('../../server/services/openai-proxy.js');
const { startAnthropicProxy, stopAnthropicProxy, setAnthropicUpstream } = await import('../../server/services/anthropic-proxy.js');

const base = {
  workingDir: path.join(ROOT, 'ws'),
  appendSystemPrompt: '',
  promptSuggestions: false,
  globalRead: false,
  dirs: [],
  maxBudgetUsd: null,
  acw: null,
  genui: true,
};

test.after(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});

test('chatCompatKey: 新字段关闭或省略时与改动前逐字一致，开启时产生独立键且 mcpWs 仍在末尾', () => {
  const k0 = chatCompatKey(base);
  assert.equal(chatCompatKey({ ...base, denyInsteadOfPrompting: false, disableResponseCompression: false }), k0);
  assert.equal(chatCompatKey({ ...base, denyInsteadOfPrompting: undefined, disableResponseCompression: null }), k0);
  assert.equal('denyInsteadOfPrompting' in JSON.parse(k0), false);
  assert.equal('disableResponseCompression' in JSON.parse(k0), false);

  const kDeny = chatCompatKey({ ...base, headless: true, denyInsteadOfPrompting: true });
  const kNoDeny = chatCompatKey({ ...base, headless: true, denyInsteadOfPrompting: false });
  assert.notEqual(kDeny, kNoDeny);
  assert.equal(JSON.parse(kDeny).denyInsteadOfPrompting, 1);
  assert.equal('denyInsteadOfPrompting' in JSON.parse(kNoDeny), false);

  const kNoComp = chatCompatKey({ ...base, disableResponseCompression: true });
  assert.notEqual(kNoComp, k0);
  assert.equal(JSON.parse(kNoComp).disableResponseCompression, 1);

  const kBoth = chatCompatKey({ ...base, headless: true, denyInsteadOfPrompting: true, disableResponseCompression: true });
  const withEpoch = withMcpWsEpoch(kBoth, 4);
  const keys = Object.keys(JSON.parse(withEpoch));
  assert.equal(keys[keys.length - 1], 'mcpWs');
  assert.equal(withMcpWsEpoch(withEpoch, 0), kBoth);
});

test('writeSessionSettingsLayer: 安全合并 acw / mcpjsonLayer / permissionsLayer 的 permissions 字段并保证失败闭合', () => {
  const dir = fs.mkdtempSync(path.join(ROOT, 'layer-'));
  const res = writeSessionSettingsLayer(
    {
      acw: { autoCompactWindow: 200000, permissions: { allow: ['Read'] } },
      mcpjsonLayer: { disabledMcpjsonServers: ['s1'], permissions: { deny: ['Bash'] } },
      permissionsLayer: { permissions: { denyInsteadOfPrompting: true } },
    },
    { dir },
  );
  assert.equal(res.error, null);
  assert.ok(res.file);
  const parsed = JSON.parse(fs.readFileSync(res.file, 'utf8'));
  assert.equal(parsed.autoCompactWindow, 200000);
  assert.deepEqual(parsed.disabledMcpjsonServers, ['s1']);
  assert.deepEqual(parsed.permissions, {
    allow: ['Read'],
    deny: ['Bash'],
    denyInsteadOfPrompting: true,
  });

  // 仅 permissionsLayer 写失败必须失败闭合
  const permFail = writeSessionSettingsLayer(
    { permissionsLayer: { permissions: { denyInsteadOfPrompting: true } } },
    { dir, write: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } },
  );
  assert.equal(permFail.file, null);
  assert.equal(permFail.error?.code, 'CLI_SETTINGS_WRITE_FAILED');

  // 仅 acw 写失败仍非阻断（向后兼容）
  const acwFail = writeSessionSettingsLayer(
    { acw: { autoCompactWindow: 200000 } },
    { dir, write: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } },
  );
  assert.deepEqual(acwFail, { file: null, error: null });
});

test('proxy: 开关关闭时不强制加 identity；anthropic-proxy 入站显式 identity 时透传 identity', async () => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push({ url: req.url, ae: req.headers['accept-encoding'] || null });
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url.includes('/chat/completions')) {
        res.end(JSON.stringify({
          id: 'c1', object: 'chat.completion', model: 'gpt-test',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }));
      } else if (req.url.includes('count_tokens')) {
        res.end(JSON.stringify({ input_tokens: 12 }));
      } else {
        res.end(JSON.stringify({
          id: 'm1', type: 'message', role: 'assistant', model: 'claude-test',
          content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 },
        }));
      }
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = upstream.address().port;

  try {
    const oaPort = await startOpenAIProxy(0);
    setOpenAIUpstream({ baseURL: `http://127.0.0.1:${upPort}`, apiKey: 'k', model: 'gpt-test', models: ['gpt-test'] });
    const oaRes = await fetch(`http://127.0.0.1:${oaPort}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-test', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(oaRes.status, 200);
    assert.notEqual(seen[0].ae, 'identity', '关闭开关且无入站 identity 时 openai-proxy 不应强制发送 identity');

    const oaIdRes = await fetch(`http://127.0.0.1:${oaPort}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'accept-encoding': 'identity' },
      body: JSON.stringify({ model: 'gpt-test', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(oaIdRes.status, 200);
    assert.equal(seen[1].ae, 'identity', '开关关闭但入站显式 accept-encoding: identity 时 openai-proxy 应透传 identity');

    const anPort = await startAnthropicProxy(0);
    setAnthropicUpstream({ baseURL: `http://127.0.0.1:${upPort}`, authToken: 'k' });
    const anDefaultRes = await fetch(`http://127.0.0.1:${anPort}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'claude-test', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(anDefaultRes.status, 200);
    assert.notEqual(seen[2].ae, 'identity', '关闭开关且无入站 identity 时 anthropic-proxy 不应强制发送 identity');

    const anIdRes = await fetch(`http://127.0.0.1:${anPort}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'accept-encoding': 'identity' },
      body: JSON.stringify({ model: 'claude-test', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(anIdRes.status, 200);
    assert.equal(seen[3].ae, 'identity', 'anthropic-proxy 应透传入站显式 accept-encoding: identity');

    const anCtRes = await fetch(`http://127.0.0.1:${anPort}/v1/messages/count_tokens`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'accept-encoding': 'identity' },
      body: JSON.stringify({ model: 'claude-test', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(anCtRes.status, 200);
    assert.equal(seen[4].ae, 'identity', 'anthropic-proxy count_tokens 应透传入站显式 accept-encoding: identity');
  } finally {
    await stopOpenAIProxy();
    await stopAnthropicProxy();
    await new Promise((r) => upstream.close(r));
  }
});

test('proxy 依赖闭包守卫: openai-proxy.js 与 anthropic-proxy.js 不得导入 ../routes/', () => {
  for (const rel of ['../../server/services/openai-proxy.js', '../../server/services/anthropic-proxy.js']) {
    const src = fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /from\s+['"]\.\.\/routes\//, `${rel} 不应反向导入 ../routes/`);
    assert.doesNotMatch(src, /import\s*\(\s*['"]\.\.\/routes\//, `${rel} 不应动态导入 ../routes/`);
  }
});

test('cleanChildEnv: 带 UTF-8 BOM 的 settings.json 显式设 "0" 时不覆写，无显式配置时正常注入 "1"', () => {
  const prefsFile = path.join(HOME, '.claude-gui', 'prefs.json');
  const settingsFile = path.join(HOME, '.claude', 'settings.json');
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  fs.writeFileSync(prefsFile, JSON.stringify({ disableResponseCompression: true }), 'utf8');
  try {
    fs.writeFileSync(
      settingsFile,
      Buffer.concat([bom, Buffer.from(JSON.stringify({ env: { CLAUDE_CODE_DISABLE_RESPONSE_COMPRESSION: '0' } }), 'utf8')]),
    );
    assert.equal(
      cleanChildEnv().CLAUDE_CODE_DISABLE_RESPONSE_COMPRESSION,
      undefined,
      '带 UTF-8 BOM 的 settings.json 显式设为 "0" 时不应被覆写为 "1"',
    );

    fs.writeFileSync(
      settingsFile,
      Buffer.concat([bom, Buffer.from(JSON.stringify({ env: {} }), 'utf8')]),
    );
    assert.equal(
      cleanChildEnv().CLAUDE_CODE_DISABLE_RESPONSE_COMPRESSION,
      '1',
      '带 UTF-8 BOM 的 settings.json 未显式配置时，开关开启应注入 "1"',
    );
  } finally {
    try { fs.unlinkSync(prefsFile); } catch {}
    try { fs.unlinkSync(settingsFile); } catch {}
  }
});
