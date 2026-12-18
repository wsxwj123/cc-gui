// r249a:信任判定自己挡住 Windows 网络共享形态(两个反斜杠开头、两个斜杠开头、长路径 UNC 前缀)。trustOf、isWorkspaceTrusted、
// isTrustedSync 最前面按 isWindowsNetworkPath 判断,遇这种形态直接按未信任返回:不 stat、不取真实路径、不起探测进程(三样都会连到
// 路径里的主机)。非 Windows 上注入 platform:'win32' 覆盖这条路。
// 非绝对路径(相对路径、空串、非字符串;Windows 上不带盘符的写法)同样在最前面挡住(安全审查建议 1,远程控制的信任判定排在路径门禁之前)。
// 隔离家目录;PATH 最前面放一个记录每次调用的假 claude(--version 报 2.1.341,workspace-trust --json 一律报已信任):判定若漏挡,
// 就会调到它并得出「已信任」。
// 用 node:test 写;直接 `node tests/unit/check-r249a-trust-network-path.mjs` 运行,任一用例失败时退出码为 1。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r249a-netpath-')));
const HOME = path.join(root, 'home');
fs.mkdirSync(HOME, { recursive: true });
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
delete process.env.CLAUDE_CONFIG_DIR;
const BIN = path.join(root, 'bin');
fs.mkdirSync(BIN);
const FAKE_LOG = path.join(root, 'fake-claude.log');
fs.writeFileSync(path.join(BIN, 'claude'), [
  '#!/bin/sh',
  `printf '%s\\n' "$*" >> '${FAKE_LOG}'`,
  'case "$1" in',
  "  --version) echo '2.1.341 (Claude Code)'; exit 0 ;;",
  `  workspace-trust) printf '{"trusted":true,"directory":"%s"}\\n' "$(pwd -P)"; exit 0 ;;`,
  'esac',
  'exit 1',
  '',
].join('\n'), { mode: 0o755 });
process.env.PATH = `${BIN}${path.delimiter}${process.env.PATH || ''}`;
const calls = () => (fs.existsSync(FAKE_LOG) ? fs.readFileSync(FAKE_LOG, 'utf8').split('\n').filter(Boolean) : []);

// 第一项是本机真实存在的目录写成两个斜杠开头的形态:macOS / Linux 把开头的 // 当 / 解析,取真实路径能成功 ——
// 判定若没在最前面挡住,就会往下 stat、取真实路径、起假 claude 探测,并得出「已信任」。
const WS = path.join(root, 'ws');
fs.mkdirSync(WS);
const bs = String.fromCharCode(92);
const NET = [`/${WS}`, '//host/share/p', `${bs}${bs}host${bs}share${bs}p`, `${bs}${bs}?${bs}UNC${bs}host${bs}share${bs}p`];
const W32 = { platform: 'win32' };

const wt = await import('../../server/services/workspace-trust.js');

test('网络共享形态:trustOf / isWorkspaceTrusted / isTrustedSync 都按未信任返回,假 claude 调用 0 次', async () => {
  for (const p of NET) {
    const info = await wt.trustOf(p, W32);
    assert.equal(info.trusted, false, p);
    assert.equal(info.source, null, p);
    assert.equal((await wt.trustOf(p, { ...W32, fresh: true })).trusted, false, p);
    assert.equal(await wt.isWorkspaceTrusted(p, W32), false, p);
    assert.equal(wt.isTrustedSync(p, W32), false, p);
  }
  assert.deepEqual(calls(), [], `判定起了命令行:${JSON.stringify(calls())}`);
});

test('夹具自检:同一个目录按本机形态判定时会调到假 claude 并得出已信任(上一条的 0 次不是假 claude 没生效)', async () => {
  const info = await wt.trustOf(WS);
  assert.equal(info.trusted, true);
  assert.equal(info.source, 'native');
  assert.ok(calls().some((c) => c.startsWith('workspace-trust')), JSON.stringify(calls()));
});

test('非绝对路径(相对路径、空串、非字符串;Windows 上不带盘符的写法):按未信任返回,不 stat、不起探测,假 claude 调用 0 次', async () => {
  const prev = process.cwd();
  // 后端工作目录切到夹具根:'ws' 相对它就是真实存在、上一条已判为信任的目录 —— 漏挡就会取到真实路径、起假 claude 或命中缓存
  process.chdir(root);
  try {
    const before = calls().length;
    for (const p of ['ws', './ws', 'ws/../ws', '.', '', undefined, null, 42]) {
      assert.equal((await wt.trustOf(p)).trusted, false, String(p));
      assert.equal((await wt.trustOf(p, { fresh: true })).trusted, false, String(p));
      assert.equal(await wt.isWorkspaceTrusted(p), false, String(p));
      assert.equal(wt.isTrustedSync(p), false, String(p));
    }
    // Windows 只认带盘符的绝对路径:相对、盘符相对、不带盘符的根路径,以及本机真实存在的 POSIX 绝对路径都不判
    for (const p of ['ws', `.${bs}ws`, `${bs}ws`, 'C:ws', WS]) {
      assert.equal((await wt.trustOf(p, W32)).trusted, false, p);
      assert.equal(await wt.isWorkspaceTrusted(p, W32), false, p);
      assert.equal(wt.isTrustedSync(p, W32), false, p);
    }
    await assert.rejects(wt.trustWorkspace('ws'), (e) => e.code === 'UNRESOLVED' && e.status === 400);
    assert.equal(calls().length, before, `判定起了命令行:${JSON.stringify(calls().slice(before))}`);
  } finally {
    process.chdir(prev);
  }
});
