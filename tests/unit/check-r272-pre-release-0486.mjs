#!/usr/bin/env node
// r272: 0.2.486 发公开版前跨平台审查 2 项必修 + 4 项小修锁定单测。
// node tests/unit/check-r272-pre-release-0486.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { managedSettingsPath } from '../../server/utils/bg-hook-settings.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

let pass = 0;
let fail = 0;
function check(name, fn) {
  try {
    fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail++;
    console.error(`  ✗ ${name}\n    ${e.message}`);
  }
}

check('1. [必修-1] src-tauri/src/lib.rs 统一使用 user_home_dir()，Windows 优先 USERPROFILE 且不留 HOME.or_else(USERPROFILE)', () => {
  const rs = read('src-tauri/src/lib.rs');
  assert.match(rs, /fn user_home_dir\(\)\s*->\s*Option<String>/, '缺少统一的 user_home_dir() 辅助函数');
  assert.doesNotMatch(
    rs,
    /std::env::var\("HOME"\)\s*\.or_else\(\|_\| std::env::var\("USERPROFILE"\)\)/,
    'lib.rs 仍残留直接 HOME.or_else(USERPROFILE) 写法（Windows 上会与 Node homedir 失配）',
  );
  const fnIdx = rs.indexOf('fn user_home_dir()');
  const fnEnd = rs.indexOf('\n}\n', fnIdx);
  assert.ok(fnIdx >= 0 && fnEnd > fnIdx, '未能完整定位 user_home_dir() 函数体');
  const fnBody = rs.slice(fnIdx, fnEnd);
  assert.match(fnBody, /#\[cfg\(target_os = "windows"\)\]/, 'user_home_dir 须按 target_os = "windows" 分流');
  assert.match(fnBody, /non_empty_env\("USERPROFILE"\)/, 'Windows 分支须优先读非空 USERPROFILE');
  const grantIdx = rs.indexOf('fn cu_grant_token()');
  const grantEnd = rs.indexOf('\n}\n', grantIdx);
  assert.ok(grantIdx >= 0 && grantEnd > grantIdx, '未能完整定位 cu_grant_token() 函数体');
  const grantBody = rs.slice(grantIdx, grantEnd);
  assert.match(grantBody, /user_home_dir\(\)/, 'cu_grant_token 须走 user_home_dir()');
});

check('2. [必修-3] WorkspaceTrustDialog 与 SidebarUpdateControl 使用 --app-w/--app-h 缩放不变量，不用裸 vw/vh', () => {
  const trust = read('client/src/components/WorkspaceTrustDialog.jsx');
  assert.doesNotMatch(trust, /\b92vw\b/, 'WorkspaceTrustDialog 仍含裸 92vw');
  assert.match(trust, /var\(--app-w,\s*100vw\)/, 'WorkspaceTrustDialog 须使用 var(--app-w,100vw)');

  // r275 将 CornerUpdateWidget 迁入左侧底栏 SidebarUpdateControl，保持同等缩放不变量守卫
  const upd = read('client/src/components/SidebarUpdateControl.jsx');
  assert.doesNotMatch(upd, /max-h-\[65vh\]/, 'SidebarUpdateControl 仍含裸 max-h-[65vh]');
  assert.match(upd, /var\(--app-w,\s*100vw\)/, 'SidebarUpdateControl 须使用 var(--app-w,100vw)');
  assert.match(upd, /var\(--app-h,\s*100d?vh\)/, 'SidebarUpdateControl 须使用 var(--app-h,100dvh)');
});

check('3. [小修-1] bg-hook-settings.managedSettingsPath 在 Windows 上大小写无关读取 ProgramFiles', () => {
  assert.equal(
    managedSettingsPath('win32', { PROGRAMFILES: 'D:\\Apps' }),
    'D:\\Apps\\ClaudeCode\\managed-settings.json',
    'PROGRAMFILES 全大写键须被识别',
  );
  assert.equal(
    managedSettingsPath('win32', { ProgramFiles: 'E:\\PF' }),
    'E:\\PF\\ClaudeCode\\managed-settings.json',
    'ProgramFiles 常规键须继续生效',
  );
  assert.equal(
    managedSettingsPath('win32', { programfiles: 'F:\\pf' }),
    'F:\\pf\\ClaudeCode\\managed-settings.json',
    'programfiles 全小写键须被识别',
  );
  assert.equal(
    managedSettingsPath('win32', { ProgramFiles: '' }),
    'C:\\Program Files\\ClaudeCode\\managed-settings.json',
    '空串须回落 C:\\Program Files',
  );
});

check('4. [小修-2] cli-session-registry.js Windows PowerShell 改用 powershellExePath 绝对路径与 -ExecutionPolicy Bypass', () => {
  const src = read('server/services/cli-session-registry.js');
  assert.match(src, /import\s*\{[^}]*powershellExePath[^}]*\}\s*from\s*['"]\.\.\/utils\/win-cmd\.js['"]/, '须导入 powershellExePath');
  assert.doesNotMatch(src, /outputOf\(\s*['"]powershell['"]/, '不得再裸调 powershell');
  assert.match(src, /outputOf\(\s*powershellExePath\(process\.env\)\s*,\s*\[\s*'-NoProfile'\s*,\s*'-NonInteractive'\s*,\s*'-ExecutionPolicy'\s*,\s*'Bypass'\s*,\s*'-Command'/, '须使用绝对路径与 -ExecutionPolicy Bypass');
});

check('5. [小修-3] cu-session.js CuRuntimeManager 默认 logger 走 console.error（落盘 server.log）', () => {
  const src = read('server/computer-use/cu-session.js');
  assert.doesNotMatch(src, /logger:\s*safeDeps\.managerLogger\s*\|\|\s*safeDeps\.logger\s*\|\|\s*\(\(line\)\s*=>\s*console\.log\(line\)\)/, '默认 logger 不得走 console.log');
  assert.match(src, /logger:\s*safeDeps\.managerLogger\s*\|\|\s*safeDeps\.logger\s*\|\|\s*\(\(line\)\s*=>\s*console\.error\(line\)\)/, '默认 logger 须走 console.error');
});

check('6. [小修-4] fork-native.js child_process.fork 显式传入 windowsHide: true', () => {
  const src = read('server/services/fork-native.js');
  const idx = src.indexOf('child = fork(CHILD_ENTRY');
  assert.ok(idx >= 0, '找不到 fork(CHILD_ENTRY');
  const block = src.slice(idx, src.indexOf('});', idx) + 3);
  assert.match(block, /windowsHide:\s*true/, 'fork 选项须含 windowsHide: true');
});

console.log(`\ncheck-r272-pre-release-0486: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
