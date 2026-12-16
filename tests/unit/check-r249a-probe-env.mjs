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
// 先清掉外部环境可能带进来的值(本机终端环境就带着它),下面断言探测拿到的 1 只能来自探测自己的设置
delete process.env.NoDefaultCurrentDirectoryInExePath;
delete process.env.GIT_NO_LAZY_FETCH;
delete process.env.GIT_ALLOW_PROTOCOL;
const BIN = path.join(root, 'bin');
fs.mkdirSync(BIN);
const LOG = path.join(root, 'probe.log');
fs.writeFileSync(path.join(BIN, 'claude'), [
  '#!/bin/sh',
  'case "$1" in',
  "  --version) echo '2.1.341 (Claude Code)'; exit 0 ;;",
  `  workspace-trust) printf '%s|%s|%s|%s\\n' "$(pwd -P)" "\${NoDefaultCurrentDirectoryInExePath-unset}" "\${GIT_NO_LAZY_FETCH-unset}" "\${GIT_ALLOW_PROTOCOL-unset}" >> '${LOG}'`,
  `    printf '{"trusted":false,"directory":"%s"}\\n' "$(pwd -P)"; exit 0 ;;`,
  'esac',
  'exit 1',
  '',
].join('\n'), { mode: 0o755 });
process.env.PATH = `${BIN}${path.delimiter}${process.env.PATH || ''}`;

const wt = await import('../../server/services/workspace-trust.js');
// 导入后端模块后,外部环境带进来的值可能重新出现在 process.env 里,这里再清一次;用例最后断言探测前后后端自身环境都没有它
// (probeNative 只往 cleanChildEnv() 复制出的子进程环境里加这一项,不改后端自身环境)
delete process.env.NoDefaultCurrentDirectoryInExePath;
delete process.env.GIT_NO_LAZY_FETCH;
delete process.env.GIT_ALLOW_PROTOCOL;

// 安全复审致命 1:探测进程(及它起的 git)同样关掉部分克隆的按需取对象
test('信任探测:在被判定的目录里起,环境带 NoDefaultCurrentDirectoryInExePath=1、GIT_NO_LAZY_FETCH=1、GIT_ALLOW_PROTOCOL=none;后端自己的环境不受影响', async () => {
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws);
  const info = await wt.trustOf(ws, { fresh: true });
  assert.equal(info.trusted, false);
  assert.equal(info.nativeCheck, 'ok');
  assert.deepEqual(fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean), [`${ws}|1|1|none`]);
  assert.equal(process.env.NoDefaultCurrentDirectoryInExePath, undefined);
  assert.equal(process.env.GIT_NO_LAZY_FETCH, undefined);
  assert.equal(process.env.GIT_ALLOW_PROTOCOL, undefined);
});
