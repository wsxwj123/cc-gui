// r249a 安全审查重要 3:信任探测(以未信任目录为工作目录跑 `claude workspace-trust --json`)的环境带
// NoDefaultCurrentDirectoryInExePath=1,Windows 上 cmd.exe 与命令行按裸名找程序时因此跳过当前目录。
// 这台机器不是 Windows,只核对环境确实传到了探测进程;Windows 上的查找顺序要真机核实。
// 隔离家目录;PATH 最前面放假 claude(--version 报 2.1.341,workspace-trust 记下工作目录与这个变量后报未信任)。
// 用 node:test 写;直接 `node tests/unit/check-r249a-probe-env.mjs` 运行,任一用例失败时退出码为 1。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r249a-probeenv-')));
const HOME = path.join(root, 'home');
fs.mkdirSync(HOME, { recursive: true });
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
delete process.env.CLAUDE_CONFIG_DIR;
delete process.env.NoDefaultCurrentDirectoryInExePath;
const BIN = path.join(root, 'bin');
fs.mkdirSync(BIN);
const LOG = path.join(root, 'probe.log');
fs.writeFileSync(path.join(BIN, 'claude'), [
  '#!/bin/sh',
  'case "$1" in',
  "  --version) echo '2.1.341 (Claude Code)'; exit 0 ;;",
  `  workspace-trust) printf '%s|%s\\n' "$(pwd -P)" "\${NoDefaultCurrentDirectoryInExePath-unset}" >> '${LOG}'`,
  `    printf '{"trusted":false,"directory":"%s"}\\n' "$(pwd -P)"; exit 0 ;;`,
  'esac',
  'exit 1',
  '',
].join('\n'), { mode: 0o755 });
process.env.PATH = `${BIN}${path.delimiter}${process.env.PATH || ''}`;

const wt = await import('../../server/services/workspace-trust.js');
// 本机终端环境带着这个变量,导入 workspace-trust.js 之后它又出现在 process.env 里(来源未查明),导入后再删一次,确保探测拿到的值只能来自探测自己的设置
delete process.env.NoDefaultCurrentDirectoryInExePath;

test('信任探测:在被判定的目录里起,环境带 NoDefaultCurrentDirectoryInExePath=1;后端自己的环境不受影响', async () => {
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws);
  const info = await wt.trustOf(ws, { fresh: true });
  assert.equal(info.trusted, false);
  assert.equal(info.nativeCheck, 'ok');
  assert.deepEqual(fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean), [`${ws}|1`]);
  assert.equal(process.env.NoDefaultCurrentDirectoryInExePath, undefined);
});
