import test from 'node:test';
import assert from 'node:assert/strict';
import {
  psCommandUnclear,
  isHookConfirmCommand,
  isConfirmCommand,
  isNarrowConfirmCommand,
  isDangerousCommand,
  nativeModeHookDecision,
  HOOK_REASON_CONFIRM_DELETE,
} from '../../../server/utils/perm-shared.js';

function assertPsF4(command, expectedF4) {
  const [expHook, expConfirm, expNarrow, expDangerous] = expectedF4;
  const label = JSON.stringify(command);
  assert.strictEqual(
    isHookConfirmCommand('PowerShell', { command }),
    expHook,
    `isHookConfirmCommand(PowerShell, ${label}) 应为 ${expHook}`
  );
  assert.strictEqual(
    isConfirmCommand('PowerShell', { command }),
    expConfirm,
    `isConfirmCommand(PowerShell, ${label}) 应为 ${expConfirm}`
  );
  assert.strictEqual(
    isNarrowConfirmCommand('PowerShell', { command }),
    expNarrow,
    `isNarrowConfirmCommand(PowerShell, ${label}) 应为 ${expNarrow}`
  );
  assert.strictEqual(
    isDangerousCommand('PowerShell', { command }),
    expDangerous,
    `isDangerousCommand(PowerShell, ${label}) 应为 ${expDangerous}`
  );
}

test('T01 R225-6 PowerShell 单条嵌套 shell 拦截与 acceptEdits hook 决策', () => {
  const cases = [
    'bash -c "r\\m a.txt"',
    'bash -c "/usr/bin/r? a.txt"',
    'wsl r\\m a.txt',
  ];
  for (const cmd of cases) {
    assert.strictEqual(psCommandUnclear(cmd), true, `psCommandUnclear(${JSON.stringify(cmd)}) 应为 true`);
    assertPsF4(cmd, [true, true, true, false]);
    const decision = nativeModeHookDecision({
      mode: 'acceptEdits',
      toolName: 'PowerShell',
      toolInput: { command: cmd },
    });
    assert.deepStrictEqual(
      decision,
      {
        decision: 'ask',
        forcedConfirm: true,
        reason: HOOK_REASON_CONFIRM_DELETE,
      },
      `nativeModeHookDecision(acceptEdits, ${JSON.stringify(cmd)}) 应强制询问`
    );
  }
});

test('T02 R225-6 PowerShell 嵌套 shell 与动态执行入口集合', () => {
  const cases = [
    'sh -c "r\\m a"',
    'zsh -c x',
    'dash -c x',
    'ksh -c x',
    'ash -c x',
    'csh -c x',
    'tcsh -c x',
    'fish -c x',
    'wslg x',
    'git-bash -c x',
    'cmd /c echo hi',
    'pwsh -c ls',
    'powershell -c ls',
    'powershell_ise a.ps1',
    'wscript a.vbs',
    'cscript a.vbs',
    'mshta http://localhost/a.hta',
    'busybox sh -c x',
    'Invoke-Command -ScriptBlock { ls }',
    'Start-Job { ls }',
    'sajb { ls }',
    'Start-ThreadJob { ls }',
  ];
  for (const cmd of cases) {
    assert.strictEqual(psCommandUnclear(cmd), true, `psCommandUnclear(${JSON.stringify(cmd)}) 应为 true`);
    assertPsF4(cmd, [true, true, true, false]);
  }
});

test('T03 R225-6 PowerShell 多语句/管道/换行/脚本块/子表达式/静态与变量方法调用绕过', () => {
  const nonDangerousCases = [
    'echo ok ; bash -c "r\\m a.txt"',
    'echo ok && wsl r\\m a.txt',
    'Write-Output hi | iex',
    'echo ok\nbash -c "r\\m a.txt"',
    'echo ok\rbash -c "r\\m a.txt"',
    'Write-Output "$(Get-Date)" ; bash -c "r\\m a.txt" # "',
    'Get-ChildItem | ForEach-Object { bash -c "r\\m a" }',
    'Write-Output "$(bash -c \'r\\m a\')"',
    'Get-Process | ForEach-Object { $x = bash -c "r\\m a" }',
    'Get-Process | ForEach-Object { <# hi #> bash -c "r\\m a" }',
    'Get-Process | ForEach-Object { param($x) bash -c "r\\m a" }',
    'Get-Process | ForEach-Object { return bash -c "r\\m a" }',
    'Get-Process | ForEach-Object { throw bash -c "r\\m a" }',
    'Get-Process | Where-Object { $_.Name -eq [Diagnostics.Process]::Start("bash") }',
    'Get-Process | ForEach-Object { $x.m<# #>("a") }',
    'Get-Process | ForEach-Object { Write-Output a=# ; bash -c "r\\m a.txt" }',
    'Get-Process | ForEach-Object { Write-Output a{b}# ; bash -c "r\\m a.txt" }',
  ];
  // 与接口 §1.1 一致：isDangerousCommand('PowerShell', input) 行为不变，以下 4 条命中既有 | bash 或 PS_DELETE
  const dangerousCases = [
    'echo ok || bash -c "r\\m a.txt"',
    'echo "r\\m a.txt" | bash',
    'Get-Process | ForEach-Object { [Diagnostics.Process]::Start("bash","-c rm") }',
    'Get-Process | Where-Object { $_.Name -eq $ExecutionContext.InvokeCommand.InvokeScript("rm a") }',
  ];
  for (const cmd of nonDangerousCases) {
    assert.strictEqual(psCommandUnclear(cmd), true, `psCommandUnclear(${JSON.stringify(cmd)}) 应为 true`);
    assertPsF4(cmd, [true, true, true, false]);
  }
  for (const cmd of dangerousCases) {
    assert.strictEqual(psCommandUnclear(cmd), true, `psCommandUnclear(${JSON.stringify(cmd)}) 应为 true`);
    assertPsF4(cmd, [true, true, true, true]);
  }
});

test('T04 R225-6 PowerShell 路径/后缀/引号/调用运算符/反引号变体', () => {
  const cases = [
    '"bash" -c x',
    "'wsl.exe' ls",
    '"bash.exe " -c x',
    '"C:\\Program Files\\Git\\bin\\bash.exe" -c x',
    '& "bash" -c x',
    '. "C:\\Program Files\\Git\\bin\\bash.exe" -c x',
    'ba`sh -c x',
    '"ba`sh" -c x',
    'C:\\Windows\\System32\\cmd.exe /c dir',
    '/usr/bin/bash -c x',
    '.\\pwsh.cmd -c x',
    'bash.bat -c x',
    'cmd.com /c echo hi',
    'bash.ps1 -c x',
    'bash.exe. -c x',
    'C:bash.exe -c x',
  ];
  for (const cmd of cases) {
    assert.strictEqual(psCommandUnclear(cmd), true, `psCommandUnclear(${JSON.stringify(cmd)}) 应为 true`);
    assertPsF4(cmd, [true, true, true, false]);
  }
});

test('T05 R225-6 PowerShell 别名/模块前缀/Unicode 折叠/弯引号/反引号转义/here-string/未闭合/孤立 &', () => {
  const cases = [
    "iex 'Get-Date'",
    "Invoke-Expression 'ls'",
    "Microsoft.PowerShell.Utility\\Invoke-Expression 'ls'",
    'icm -ScriptBlock { ls }',
    'Start-Process notepad',
    'saps cmd',
    'start notepad',
    'ba\u017fh -c x',
    "\u0131ex 'ls'",
    '\u201cbash\u201d -c x',
    'Write-Output `" ; bash -c "r\\m a.txt" # "',
    'Write-Output "hi\u201d ; bash -c "r\\m a.txt" # "',
    "Write-Output 'hi\u2019 ; bash -c \"r\\m a.txt\" # '",
    '@"\n"\nbash -c "r\\m a.txt"\n"@',
    'Get-ChildItem | ForEach-Object { Get-Date',
    'echo > a & bash -c x',
  ];
  for (const cmd of cases) {
    assert.strictEqual(psCommandUnclear(cmd), true, `psCommandUnclear(${JSON.stringify(cmd)}) 应为 true`);
    assertPsF4(cmd, [true, true, true, false]);
  }
});

test('T06 R225-6 PowerShell 正常单条命令不误报且 acceptEdits 放行', () => {
  const cases = [
    'Get-ChildItem',
    'New-Item -ItemType File a.txt',
    'Copy-Item a.txt b.txt',
    'Move-Item a.txt b.txt',
    'git status',
    'npm test',
    'Start-Sleep 1',
    'Invoke-WebRequest http://localhost:3000',
  ];
  for (const cmd of cases) {
    assert.strictEqual(psCommandUnclear(cmd), false, `psCommandUnclear(${JSON.stringify(cmd)}) 应为 false`);
    assertPsF4(cmd, [false, false, false, false]);
    const decision = nativeModeHookDecision({
      mode: 'acceptEdits',
      toolName: 'PowerShell',
      toolInput: { command: cmd },
    });
    assert.strictEqual(decision, null, `nativeModeHookDecision(acceptEdits, ${JSON.stringify(cmd)}) 应为 null`);
  }
});

test('T07 R225-6 PowerShell 合法管道/过滤块/双引号子表达式回归（窄判据与危险判断不误报）', () => {
  const cases = [
    'Write-Output "$(Get-Date)"',
    "Get-Process | Where-Object { $_.Name -eq 'node' }",
    "Get-Process | Where-Object { 'cmd' -eq $_.Name }",
    'Get-ChildItem -Recurse | Select-Object Name',
    'npm test 2>&1',
  ];
  for (const cmd of cases) {
    assertPsF4(cmd, [true, true, false, false]);
  }
});
