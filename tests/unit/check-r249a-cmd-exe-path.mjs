// r249a 安全审查重要 3:经 cmd.exe 起进程时按绝对路径起 cmd.exe。Windows 上按裸名起程序会先查工作目录,以未信任目录为
// 工作目录起的进程(信任探测)若按裸名起 cmd.exe,目录里放一个 cmd.exe 就会被执行。
// cmdExePath:ComSpec 是带盘符的绝对路径、文件名是 cmd.exe 时用它,否则 %SystemRoot%\System32\cmd.exe(SystemRoot 不可用时
// C:\Windows)。只做计算、不起进程;隔离家目录。
// 用 node:test 写;直接 `node tests/unit/check-r249a-cmd-exe-path.mjs` 运行,任一用例失败时退出码为 1。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r249a-cmdexe-')));
process.env.HOME = root;
process.env.USERPROFILE = root;

const { cmdExePath, winCmdSpawnSpec } = await import('../../server/utils/win-cmd.js');
const { claudeExecSpec } = await import('../../server/utils/claude-resolver.js');

test('cmdExePath:ComSpec 合格就用,否则回退到 SystemRoot 下的 System32\\cmd.exe', () => {
  assert.equal(cmdExePath({ ComSpec: 'C:\\Windows\\system32\\cmd.exe', SystemRoot: 'D:\\Win' }), 'C:\\Windows\\system32\\cmd.exe');
  assert.equal(cmdExePath({ COMSPEC: 'E:\\x\\CMD.EXE' }), 'E:\\x\\CMD.EXE');
  // 裸名、相对路径、不带盘符的根路径、盘符相对路径、别的程序、带引号、非字符串:都不用
  for (const bad of ['cmd.exe', '.\\cmd.exe', '\\Windows\\System32\\cmd.exe', 'C:cmd.exe', 'C:\\x\\pwsh.exe', '"C:\\Windows\\system32\\cmd.exe"', '', 42]) {
    assert.equal(cmdExePath({ ComSpec: bad, SystemRoot: 'D:\\Win' }), 'D:\\Win\\System32\\cmd.exe', String(bad));
  }
  assert.equal(cmdExePath({}), 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(cmdExePath({ SystemRoot: 'Windows' }), 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(cmdExePath({ SystemRoot: 'D:\\Win\\' }), 'D:\\Win\\System32\\cmd.exe');
});

test('winCmdSpawnSpec 与 claudeExecSpec(win32、.cmd 垫片)起的都是带盘符绝对路径的 cmd.exe,引号拼接不变', () => {
  const s = winCmdSpawnSpec('C:\\npm\\claude.cmd', ['workspace-trust', '--json'], {});
  assert.equal(s.file, cmdExePath());
  assert.match(s.file, /^[A-Za-z]:\\.*\\cmd\.exe$/i);
  assert.deepEqual(s.args, ['/d', '/s', '/c', '""C:\\npm\\claude.cmd" "workspace-trust" "--json""']);
  assert.equal(s.opts.windowsVerbatimArguments, true);
  assert.equal(claudeExecSpec('C:\\npm\\claude.cmd', ['--version'], 'win32').file, cmdExePath());
});
