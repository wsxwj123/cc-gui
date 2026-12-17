// r249b:起命令行处带上 .mcp.json 拦截名单(接口第 2 节「哪些服务器启动」)。
// · chatCompatKey:名单进兼容键(排在 mcpWs 之前),为空时键与改动前逐字相同;withMcpWsEpoch 改代数时名单保留。
// · bgHookSettings:名单并进后台派发的同一个设置文件,为空时内容与改动前逐字相同。
// 用 node:test 写;直接 `node tests/unit/check-r249b-mcpjson-launch.mjs` 运行,任一用例失败时退出码为 1。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r249b-launch-')));
process.env.HOME = path.join(ROOT, 'home');
process.env.USERPROFILE = process.env.HOME;
fs.mkdirSync(path.join(process.env.HOME, '.claude'), { recursive: true });
const { chatCompatKey, withMcpWsEpoch } = await import('../../server/routes/chat.js');
const { bgHookSettings } = await import('../../server/utils/bg-hook-settings.js');

const base = { workingDir: path.join(ROOT, 'ws'), appendSystemPrompt: '', promptSuggestions: false, globalRead: false, dirs: [], maxBudgetUsd: null, acw: null, genui: true };

test('chatCompatKey:名单为空或不给时键相同;名单不同键不同;mjOff 排在 mcpWs 之前', () => {
  const k0 = chatCompatKey(base);
  assert.equal(chatCompatKey({ ...base, mjOff: [] }), k0);
  const kb = chatCompatKey({ ...base, mjOff: ['b'] });
  const kab = chatCompatKey({ ...base, mjOff: ['a', 'b'] });
  assert.notEqual(kb, k0);
  assert.notEqual(kab, kb);
  assert.deepEqual(JSON.parse(kab).mjOff, ['a', 'b']);
  const withEpoch = withMcpWsEpoch(kab, 3);
  const keys = Object.keys(JSON.parse(withEpoch));
  assert.deepEqual(keys.slice(-2), ['mjOff', 'mcpWs']);
  assert.equal(withMcpWsEpoch(withEpoch, 0), kab);
  // 名单读不全:mjNone 进键(为 false 时不出现),也排在 mcpWs 之前
  assert.equal(chatCompatKey({ ...base, mjNone: false }), k0);
  const kn = chatCompatKey({ ...base, mjOff: ['a'], mjNone: true });
  assert.notEqual(kn, chatCompatKey({ ...base, mjOff: ['a'] }));
  assert.deepEqual(Object.keys(JSON.parse(withMcpWsEpoch(kn, 2))).slice(-3), ['mjOff', 'mjNone', 'mcpWs']);
});

test('bgHookSettings:名单非空时并进设置、文件名随之变化;为空时与改动前逐字相同', () => {
  const args = { mode: 'default', port: 7881, node: '/usr/bin/node', script: '/x/hook.mjs', waitMs: 1000, dir: ROOT, platform: 'darwin' };
  const plain = bgHookSettings(args);
  assert.deepEqual(bgHookSettings({ ...args, disabledMcpjsonServers: [] }), plain);
  assert.deepEqual(Object.keys(JSON.parse(plain.text)), ['hooks']);
  const off = bgHookSettings({ ...args, disabledMcpjsonServers: ['a', 'my.srv x'] });
  assert.deepEqual(JSON.parse(off.text).disabledMcpjsonServers, ['a', 'my.srv x']);
  assert.deepEqual(JSON.parse(off.text).hooks, JSON.parse(plain.text).hooks);
  assert.notEqual(off.file, plain.file);
});
