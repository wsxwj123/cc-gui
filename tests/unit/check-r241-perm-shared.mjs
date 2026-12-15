#!/usr/bin/env node
// r241 T1:server/utils/perm-shared.js 新增与改判的判定函数 —— confirmText(标准提交写法换占位)、isNarrowConfirmCommand(窄判据)、
// isDangerousCommand(危险命令判断,用户卡点 1 选项 3:两种 Shell 都按删除命令先问)、PowerShell 删除动词补 .Delete( 与 ::Delete(。
// 常用命令表取自 .devflow/r241-delete-confirm/scripts/probe-criteria.mjs(方案 1.5)。
// node tests/unit/check-r241-perm-shared.mjs
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const m = await import(join(root, 'server/utils/perm-shared.js'));
let failed = 0;
const check = (name, fn) => {
  try { fn(); console.log(`  ✓ ${name}`); } catch (e) { failed += 1; console.log(`  ✗ ${name}\n      ${String(e.message).split('\n')[0]}`); }
};
const B = (command) => ({ command });
const NL = String.fromCharCode(10);
const DOTLESS_I = String.fromCharCode(0x131);
const LONG_S = String.fromCharCode(0x17f);
const HD = (pre, body, suf = '') => `${pre}"$(cat <<'EOF'${NL}${body}${NL}EOF${NL})"${suf}`;
const canonRmBody = HD('git commit -m ', `chore: clean${NL}${NL}cleanup note: do not run rm -rf build here`);
const unquotedEnd = `git commit -m "$(cat <<EOF${NL}feat: r241${NL}${NL}details${NL}EOF${NL})"`;
const canonThenRm = HD('git commit -m ', 'feat: r241', ' && rm -rf build');

check('confirmText:标准写法换占位,其余原样;交给命令行的命令不变', () => {
  assert.equal(m.confirmText(canonRmBody), 'git commit -m "HEREDOC_BODY"');
  for (const c of [unquotedEnd, canonThenRm, 'rm -rf build', 'git status', '']) assert.equal(m.confirmText(c), c, JSON.stringify(c));
  const input = B(canonRmBody);
  m.isConfirmCommand('Bash', input); m.isNarrowConfirmCommand('Bash', input); m.isDangerousCommand('Bash', input);
  assert.equal(input.command, canonRmBody);
});

check('isConfirmCommand(「接受编辑」档卡片):标准写法不强制确认;结束词不带引号、提交后接 && rm -rf 照旧强制确认', () => {
  assert.equal(m.isConfirmCommand('Bash', B(canonRmBody)), false);
  assert.equal(m.isConfirmCommand('Bash', B(HD('git commit -m ', 'feat: first'))), false);
  assert.equal(m.isConfirmCommand('Bash', B(unquotedEnd)), true);
  assert.equal(m.isConfirmCommand('Bash', B(canonThenRm)), true);
  assert.equal(m.isHookConfirmCommand('Bash', B(canonRmBody)), false, '执行前检查判据结果不变');
  assert.equal(m.isHookConfirmCommand('Bash', B(unquotedEnd)), true, '执行前检查判据结果不变');
  assert.equal(m.isHookConfirmCommand('Bash', B(canonThenRm)), true, '执行前检查判据结果不变');
});

// 方案 1.5 的常用命令(63 条 Bash、26 条 PowerShell)
const bash = ['git status', 'git diff --stat', 'git log --oneline -5', 'git add -A', 'git commit -m "fix: x"', 'git push', 'git checkout -b feat/x', 'git stash',
  'ls -la', 'cat package.json', 'head -50 src/a.js', 'grep -rn "foo" src', 'rg foo src', "find . -name '*.js'", 'npm install', 'npm test', 'npm run build',
  'npx tsc --noEmit', 'node scripts/a.js', 'python3 -m pytest -q', 'pip install -r requirements.txt', 'mkdir -p dist', 'cp a.txt b.txt', 'mv a.txt b.txt',
  'touch x.txt', 'echo "x" > f.txt', "sed -i '' 's/a/b/' f.txt", "awk '{print $1}' f.txt", 'curl -s http://localhost:3000/health', 'docker ps', 'make',
  'cargo build', 'go test ./...', 'chmod +x run.sh', './run.sh', 'bash scripts/test.sh', 'cd src && ls', 'export FOO=bar && npm test', 'FOO=1 npm test',
  'for f in *.txt; do echo "$f"; done', 'ls *.md', 'wc -l src/*.js', 'jq . a.json', 'tar -czf a.tgz dist', 'kill 1234', 'ps aux | grep node', 'lsof -i :3000',
  'which node', '"$HOME/bin/tool" --version', '$EDITOR f.txt', './node_modules/.bin/eslint .', `python3 - <<'PY'${NL}print(1)${NL}PY`,
  `cat > notes.txt <<EOF${NL}x${NL}EOF`, HD('git commit -m ', 'fix: y'), 'npm run clean', 'rm f.txt', 'rm -rf dist',
  "find . -name '*.tmp' -delete", 'git clean -fd', 'xargs rm < list.txt', 'timeout 5 rm f.txt', "python3 -c 'import os; os.remove(\"f\")'", ': > f.txt'];
const ps = ['Get-ChildItem', 'Get-Content a.txt', 'Set-Location src', 'New-Item -ItemType Directory dist', 'Copy-Item a.txt b.txt', 'Move-Item a.txt b.txt',
  'npm install', 'npm test', 'git status', 'Select-String -Pattern foo -Path *.js', "Get-Process | Where-Object { $_.Name -eq 'node' }", "$env:FOO = 'bar'",
  'Write-Output $env:PATH', 'Test-Path a.txt', 'Invoke-WebRequest http://localhost:3000', 'dotnet build', 'Get-ChildItem -Recurse | Select-Object Name',
  "Set-Content a.txt 'x'", 'Remove-Item a.txt', 'Remove-Item -Recurse -Force dist', 'ri a.txt', 'cmd /c del a.txt', "[IO.File]::Delete('a.txt')",
  'Get-ChildItem *.tmp | ForEach-Object { $_.Delete() }', 'Clear-Content a.txt', "iex 'Get-Date'"];

check('窄判据:Bash 63 条常用命令命中正好 7 条(5 条删除 + 2 条命令名写成变量);heredoc 本身不命中', () => {
  assert.equal(bash.length, 63);
  const hits = bash.filter((c) => m.isNarrowConfirmCommand('Bash', B(c)));
  assert.deepEqual(hits, ['"$HOME/bin/tool" --version', '$EDITOR f.txt', 'rm f.txt', 'rm -rf dist', "find . -name '*.tmp' -delete", 'git clean -fd', 'timeout 5 rm f.txt']);
});

check('窄判据:PowerShell 26 条命中 8 条(方案 1.5 的 7 条 + 补上的 $_.Delete());Clear-Content、Move-Item 是已知局限', () => {
  assert.equal(ps.length, 26);
  const hits = ps.filter((c) => m.isNarrowConfirmCommand('PowerShell', B(c)));
  assert.deepEqual(hits, ["$env:FOO = 'bar'", 'Remove-Item a.txt', 'Remove-Item -Recurse -Force dist', 'ri a.txt', 'cmd /c del a.txt', "[IO.File]::Delete('a.txt')",
    'Get-ChildItem *.tmp | ForEach-Object { $_.Delete() }', "iex 'Get-Date'"]);
});

check('窄判据:PowerShell 首词认不出或是执行字符串 / 另起进程的命令都命中,普通命令不命中', () => {
  for (const c of ['iex x', 'Invoke-Expression $s', 'INVOKE-COMMAND -ScriptBlock { ls }', 'icm x', 'Start-Process notepad', 'saps x', 'start x', 'powershell -c ls',
    'pwsh -c ls', 'pwsh.exe -c ls', 'PowerShell.EXE -c ls', "& 'rm' a", '. rm a', '.\\build.ps1', 'C:\\tools\\x.exe', `Remove-${DOTLESS_I}tem a.txt`, `cmd /c era${LONG_S}e a.txt`,
    'Get-Item x | % { $_.delete() }', '']) {
    assert.equal(m.isNarrowConfirmCommand('PowerShell', B(c)), true, JSON.stringify(c));
  }
  for (const c of ['Get-ChildItem', 'git status', 'dotnet build', 'New-Item -ItemType File a.txt', 'Write-Output "Delete me"', 'Start-Sleep 1']) {
    assert.equal(m.isNarrowConfirmCommand('PowerShell', B(c)), false, JSON.stringify(c));
  }
});

check('窄判据:标准提交写法(正文含 rm -rf)不命中;其余工具 false;形态未知与超长命中', () => {
  assert.equal(m.isNarrowConfirmCommand('Bash', B(canonRmBody)), false);
  assert.equal(m.isNarrowConfirmCommand('Bash', B(canonThenRm)), true);
  assert.equal(m.isNarrowConfirmCommand('Bash', B('cd sub && rm f.txt')), true);
  assert.equal(m.isNarrowConfirmCommand('Bash', B('curl -s http://127.0.0.1:1/x')), false);
  assert.equal(m.isNarrowConfirmCommand('Bash', B('mkdir d1')), false);
  assert.equal(m.isNarrowConfirmCommand('Write', { file_path: '/x', command: 'rm a' }), false);
  assert.equal(m.isNarrowConfirmCommand('Bash', {}), true);
  assert.equal(m.isNarrowConfirmCommand('PowerShell', { Command: 'Remove-Item a' }), true, '输入字段不是 command 按形态未知');
  assert.equal(m.isNarrowConfirmCommand('Bash', B('ls '.repeat(30000))), true, '超过 64 KB');
});

check('危险命令判断(选项 3):Bash 危险清单或删除闭集;PowerShell 危险清单(折叠后)或删除动词;其余工具 false', () => {
  for (const c of ['rm a.txt', 'rm -rf d', 'cd sub && rm f.txt', 'rmdir d', 'git push --force', 'npm install x', 'sudo ls', "find . -name '*.tmp' -delete", canonThenRm]) {
    assert.equal(m.isDangerousCommand('Bash', B(c)), true, JSON.stringify(c));
  }
  for (const c of ['mkdir d', 'git status', 'echo rm x', 'git rm x', 'curl -s http://x', canonRmBody, ': > f.txt', 'xargs rm < l.txt']) {
    assert.equal(m.isDangerousCommand('Bash', B(c)), false, JSON.stringify(c));
  }
  for (const c of ['Remove-Item a.txt', 'ri a.txt', 'del a.txt', "[IO.File]::Delete('a.txt')", 'ls | % { $_.Delete() }', 'npm install', 'Remove-Item -Recurse d',
    `Remove-${DOTLESS_I}tem a.txt`, `Get-ChildItem | Remove-${DOTLESS_I}tem -${LONG_S}ecurse`]) {
    assert.equal(m.isDangerousCommand('PowerShell', B(c)), true, JSON.stringify(c));
  }
  for (const c of ['Get-ChildItem', 'git status', 'Clear-Content a.txt', 'Move-Item a b', 'New-Item d']) assert.equal(m.isDangerousCommand('PowerShell', B(c)), false, JSON.stringify(c));
  assert.equal(m.isDangerousCommand('Write', { file_path: '/x', command: 'rm -rf /' }), false);
  assert.equal(m.isDangerousCommand('Bash', {}), true, '形态未知按危险');
  assert.equal(m.isDangerousCommand('Bash', B('ls '.repeat(30000))), true, '超过 64 KB 按危险');
});

check('危险命令判断:默认对 confirmText 判(标准写法正文的 rm -rf 不算),original 对原文判(第三方「自动」档执行前检查)', () => {
  assert.equal(m.isDangerousCommand('Bash', B(canonRmBody)), false);
  assert.equal(m.isDangerousCommand('Bash', B(canonRmBody), { original: true }), true);
  assert.equal(m.isDangerousCommand('Bash', B('rm a.txt'), { original: true }), true);
  assert.equal(m.isDangerousCommand('Bash', B('git status'), { original: true }), false);
});

check('PowerShell 删除动词补 .Delete( 与 ::Delete(:执行前检查判据与卡片强制确认同样命中', () => {
  for (const c of ["[System.IO.File]::Delete('a.txt')", '(Get-Item a.txt).Delete()', 'ls | % { $_.DELETE() }']) {
    assert.equal(m.isHookConfirmCommand('PowerShell', B(c)), true, JSON.stringify(c));
    assert.equal(m.isConfirmCommand('PowerShell', B(c)), true, JSON.stringify(c));
  }
});

if (failed) { console.log(`check-r241-perm-shared: ${failed} 项失败`); process.exit(1); }
console.log('check-r241-perm-shared: 全部通过');
