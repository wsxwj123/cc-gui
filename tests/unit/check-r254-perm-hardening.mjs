#!/usr/bin/env node
// r254(R225-6 + R241-13b) 专项白盒单测:覆盖内部边界、状态机细节、源码静态守卫与 16 KB 性能预算。
// node tests/unit/check-r254-perm-hardening.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const permPath = join(root, 'server/utils/perm-shared.js');
const m = await import(permPath);

let passed = 0;
let failed = 0;
const check = (name, fn) => {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`  ✗ ${name}\n      ${String(e.message).split('\n')[0]}`);
  }
};

const B = (command) => ({ command });
const f4 = (tool, command) => [
  m.isHookConfirmCommand(tool, B(command)),
  m.isConfirmCommand(tool, B(command)),
  m.isNarrowConfirmCommand(tool, B(command)),
  m.isDangerousCommand(tool, B(command)),
];

check('静态守卫:零 Node 依赖、无后行断言、单点 PS_DELETE.test(、无旧 PS_RUNNER_COMMANDS、无不可见字符', () => {
  const src = readFileSync(permPath, 'utf8');
  assert.ok(!/^\s*import\s/m.test(src) && !/\brequire\s*\(/.test(src), '不得含 import/require');
  assert.ok(!/\(\?<[=!]/.test(src), '不得含正则后行断言');
  assert.equal((src.match(/PS_DELETE\.test\(/g) || []).length, 1, 'PS_DELETE.test( 仅允许 1 处');
  assert.ok(!/\bPS_RUNNER_COMMANDS\b/.test(src), '旧 PS_RUNNER_COMMANDS 应已删除');
  assert.ok(
    !/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u2018-\u201E\u0131\u017f]/.test(src),
    '源码不得含字面不可见字符、弯引号、无点 i 或长 s'
  );
  const expectedExports = [
    'FILE_DESTROY_BASH', 'OTHER_DANGEROUS_BASH', 'DANGEROUS_BASH', 'NATIVE_AUTO_DELETE',
    'PS_DELETE', 'PS_UNCLEAR', 'psCommandUnclear',
    'CONFIRM_COMMAND_MAX_BYTES', 'confirmText', 'isConfirmCommand',
    'isNarrowConfirmCommand', 'isDangerousCommand', 'isHookConfirmCommand',
    'modeBreadth', 'isCliModeWider', 'NATIVE_GUI_MODES',
    'HOOK_REASON_CONFIRM_DELETE', 'HOOK_REASON_MCP_AUTO', 'HOOK_REASON_SLOT_ALLOW',
    'nativeModeHookDecision', 'canonicalHeredocText', 'bashCommandUnclear',
  ];
  for (const name of expectedExports) {
    assert.ok(Object.hasOwn(m, name), `缺少既有导出符号: ${name}`);
  }
});

check('R225-6 PowerShell 状态机:双引号 dquote 帧、双写引号、反引号转义与悬空反引号', () => {
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Write-Output "a""b"')), false);
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Write-Output "a`"b"')), false);
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Write-Output "now: $(Get-Date) ok"')), false);
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Write-Output "hi`')), true, '双引号内悬空反引号应拦截');
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Write-Output "unclosed')), true, '未闭合双引号应拦截');
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B("Write-Output 'a''b'")), false);
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B("Write-Output 'unclosed")), true, '未闭合单引号应拦截');
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Write-Output "$(Write-Output "inner $(bash -c x)")"')), true);
});

check('R225-6 PowerShell 状态机:脚本块字面量比较、关键字引出、param 闭合与注释/重定向边界', () => {
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B("Get-Process | Where-Object { 'cmd' -like $_.Name }")), false);
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Get-Process | Where-Object { "cmd" -eq $_.Name }')), false);
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B("Get-Process | Where-Object { 'bash' }")), false);
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Get-Process | Where-Object { "hi`n" -eq $_.Name }')), true, '块首双引号含反引号拦截');
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Get-Process | Where-Object { "$(Get-Date)" -eq $_.Name }')), true, '块首双引号含 $( 拦截');
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B("Get-Process | Where-Object { 'bash' -c x }")), true, '块首单引号后非比较符拦截');
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Get-Process | ForEach-Object { param($a) Get-Date }')), false);
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Get-Process | ForEach-Object { param($a) bash -c x }')), true);
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Get-Process | ForEach-Object { $x=bash -c x }')), true, '无空格赋值后拦截');
  for (const kw of ['return', 'throw', 'else', 'do', 'try', 'finally', 'begin', 'process', 'end', 'trap']) {
    assert.equal(
      m.isNarrowConfirmCommand('PowerShell', B(`Get-Process | ForEach-Object { ${kw} bash -c x }`)),
      true,
      `块内关键字 ${kw} 后嵌套 shell 应拦截`
    );
  }
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('npm test *>&1')), false);
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('npm test 2> &1')), true, '> 与 & 有空格应拦截');
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('npm test 2>&&1')), true, '2>&&1 应按 && 重置并拦截非命令首词');
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('# only comment')), true, '无顶层命令应拦截');
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Get-Date <# unclosed')), true, '未闭合块注释应拦截');
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Get-Process | ForEach-Object { $x.m <# a #> <# b #> () }')), true, '跨多块注释方法调用应拦截');
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B("Get-Date ; @'\nhi\n'@")), true, '单引号 here-string 应拦截');
  for (const cp of [0x2018, 0x2019, 0x201a, 0x201b, 0x201c, 0x201d, 0x201e]) {
    const ch = String.fromCharCode(cp);
    assert.equal(
      m.isNarrowConfirmCommand('PowerShell', B(`Write-Output ${ch}hi${ch}`)),
      true,
      `弯引号 U+${cp.toString(16)} 应拦截`
    );
  }
});

check('R241-13b Bash 状态机:算术降级、连续空槽合并、partsCanEndWithFind 与 RUNNER_OPTS 穿透', () => {
  // 嵌套算术 vs 算术回退
  assert.deepEqual(f4('Bash', 'find . -ex$(((true));:)ec rm {} +'), [true, true, true, true]);
  assert.deepEqual(f4('Bash', 'echo $(((r\'\'m a.txt));:)'), [true, true, true, false]);
  assert.deepEqual(f4('Bash', 'echo $((1 + 2))'), [false, false, false, false]);
  assert.deepEqual(f4('Bash', 'echo $((1 + $(date)))'), [true, true, true, false]);
  assert.deepEqual(f4('Bash', 'echo $((1 + $(r\'\'m a.txt)))'), [true, true, true, false]);
  // 连续空槽合并
  assert.deepEqual(f4('Bash', 'find . -ex$(:)$(true)ec rm {} +'), [true, true, true, true]);
  assert.deepEqual(f4('Bash', 'find . $(:)$(echo -e)xec rm {} +'), [true, true, true, true]);
  // partsCanEndWithFind 正反边界(非首词位排除 F3 干扰)
  assert.deepEqual(f4('Bash', 'f$(echo in)d . -delete'), [true, true, true, true]);
  assert.deepEqual(f4('Bash', 'fi$(echo nd).exe . -exec rm {} +'), [true, true, true, true]);
  assert.deepEqual(f4('Bash', 'echo bind$(echo x) -delete'), [false, false, false, false]);
  assert.deepEqual(f4('Bash', 'echo mind$(echo x) -delete'), [false, false, false, false]);
  assert.deepEqual(f4('Bash', 'echo if$(echo x) -delete'), [false, false, false, false]);
  assert.deepEqual(f4('Bash', 'echo df$(echo x) -delete'), [false, false, false, false]);
  // RUNNER_OPTS 选项穿透
  assert.deepEqual(f4('Bash', "env -u FOO $(printf '\\x66\\x69\\x6e\\x64') . -delete"), [true, true, true, true]);
  assert.deepEqual(f4('Bash', "timeout 5 $(printf '\\x66\\x69\\x6e\\x64') . -delete"), [true, true, true, true]);
  assert.deepEqual(f4('Bash', "env -- $(printf '\\x66\\x69\\x6e\\x64') . -exec rm {} +"), [true, true, true, true]);
  assert.deepEqual(f4('Bash', "FOO=bar env -i $(printf '\\x66\\x69\\x6e\\x64') . -delete"), [true, true, true, true]);
});

check('R241-13b Bash 状态机:多 heredoc 同步、<<- 制表符结束行、ANSI-C 转义与引号带分号 -delete', () => {
  // 同行多 heredoc:第二段正文命中
  const multiHd = "cat <<A ; cat <<B\ndon't\nA\nfind . -ex$(true)ec rm {} +\nB\n";
  assert.deepEqual(f4('Bash', multiHd), [true, true, true, true]);
  // <<- 去前导制表符闭合后,后文命中
  const dashHd = "cat <<-EOF\n\tdon't\n\tEOF\nfind . -ex$(true)ec rm {} +";
  assert.deepEqual(f4('Bash', dashHd), [true, true, true, true]);
  // ANSI-C $'...' 转义边界:Pass 3 中 \e 不应拼出 -exec(带分号参数绕过 Pass 1/2 隔离验证 Pass 3)
  assert.deepEqual(f4('Bash', "find . -name 'a;b' $'-ex\\ec' -print"), [false, false, false, false]);
  assert.deepEqual(f4('Bash', "find . $'-ex\\\\ec' -print"), [false, false, false, false]);
  assert.deepEqual(f4('Bash', "find . $'-exec' rm {} +"), [true, true, true, true]);
  // 双引号内 $'...' 不作 ANSI-C 解析
  assert.deepEqual(f4('Bash', 'find . -name "$\'foo\'" -print'), [false, false, false, false]);
  // 引号带分号参数 + -delete(FILE_DESTROY_BASH 不跨分号,由 bashFindExec Pass 3 守住)
  assert.deepEqual(f4('Bash', "find . -name 'a;b' -delete"), [true, true, true, true]);
  // 嵌套 ${A:-${B:-$(echo ec)}} hadSub 多层向上传播
  assert.deepEqual(f4('Bash', 'find . -ex${A:-${B:-$(echo ec)}} rm {} +'), [true, true, true, true]);
  // 双引号内 \\\LF 单遍去转义不误删第二个 \
  assert.deepEqual(f4('Bash', 'echo "`find . -name \\"a;b\\" -ex\\\\\nec rm {} +`"'), [true, true, true, true]);
});

check('安全审计一轮回归(F1-F5):嵌套引号/$\\x27...\\x27/谓词纯替换/双引号${...}单引号/PS \\r注释与非$方法调用', () => {
  // F1:双层嵌套引号 / heredoc / $'...' 隔离递归(depth < 3)
  assert.deepEqual(f4('Bash', 'bash -c \'sh -c "find . -name \\"a;b\\" -delete"\''), [true, true, true, true]);
  assert.deepEqual(f4('Bash', 'bash -c \'sh -c "find . -name \\"a;b\\" -exec echo {} +"\''), [true, true, true, true]);
  assert.deepEqual(f4('Bash', 'bash -c $\'find . -name "a;b" -delete\''), [true, true, true, true]);
  assert.deepEqual(f4('Bash', 'bash -c \'bash <<EOF\nfind . -name "a;b" -de$(true)lete\nEOF\n\''), [true, true, true, true]);

  // F2:find 谓词位纯命令替换与 2 字符子序列命中,同时保住路径位与带值谓词防误报
  assert.deepEqual(f4('Bash', "find . $(printf '%s%s' -de lete)"), [true, true, true, true]);
  assert.deepEqual(f4('Bash', "find . $(printf '%s%s' -ex ec) rm {} +"), [true, true, true, true]);
  assert.deepEqual(f4('Bash', "find . $(printf '%s' -)ex$(printf '%s' ec) rm {} +"), [true, true, true, true]);
  assert.deepEqual(f4('Bash', "find . $(printf '%s' -)ok rm {} \\;"), [true, true, true, true]);
  assert.deepEqual(f4('Bash', "find $(git rev-parse --show-toplevel) -name '*.js'"), [false, false, false, false]);
  assert.deepEqual(f4('Bash', 'find `pwd` -type f'), [false, false, false, false]);
  assert.deepEqual(f4('Bash', 'find "./$(app)dir" -type f'), [false, false, false, false]);
  assert.deepEqual(f4('Bash', 'find -L $(pwd) -type f'), [false, false, false, false]);
  assert.deepEqual(f4('Bash', 'find . x``y -print'), [false, false, false, false]);
  assert.deepEqual(f4('Bash', 'find . -fprintf out.txt "-$(date)"'), [false, false, false, false]);

  // F3:双引号内 ${...} 遇单引号不压 squote
  assert.deepEqual(f4('Bash', 'find . -name "a;b" -o -name "${x:-\'}" -o -de$(true)lete'), [true, true, true, true]);
  assert.deepEqual(f4('Bash', 'find . -name "a;b" -o -name "${a:-${b:-\'}}" -o -de$(true)lete'), [true, true, true, true]);

  // F4:PowerShell 行注释按 \r 与 \n 共同终止
  assert.deepEqual(f4('PowerShell', 'Write-Output ok ; # comment\rbash -c "r\\m a.txt"'), [true, true, true, false]);
  assert.deepEqual(f4('PowerShell', 'Write-Output "$(Write-Output ok ; # x\rbash -c y\n)"'), [true, true, true, false]);

  // F5:PowerShell 非 $ 接收者方法调用统一拦截,合法块与命令零误报
  for (const cmd of [
    'Write-Output ($ExecutionContext.InvokeCommand).InvokeScript("r\\m a")',
    'Write-Output ${ExecutionContext}.InvokeCommand.InvokeScript("r\\m a")',
    'Write-Output (Get-Variable ExecutionContext -ValueOnly).InvokeCommand.InvokeScript("r\\m a")',
    'Write-Output ($a)[0].InvokeScript("r\\m a")',
    'Get-Process | Where-Object { $_.Name -eq ($ExecutionContext.InvokeCommand).InvokeScript("r\\m a") }',
    'Get-Process | Where-Object { $_.Name -eq ($a)[0].InvokeScript <# c #> ("r\\m a") }',
    '($ExecutionContext.InvokeCommand).InvokeScript("r\\m a")',
    '${ExecutionContext}.InvokeCommand.InvokeScript("r\\m a")',
  ]) {
    assert.deepEqual(f4('PowerShell', cmd), [true, true, true, false], `F5 应拦截: ${cmd}`);
  }
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B("Get-Process | Where-Object { $_.Name -eq 'node' }")), false);
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Get-ChildItem -Recurse | Select-Object Name')), false);
});

check('安全审计一轮回归(I1-I4 与建议收口):PS 代理与 ForEach-Object、$\\x27...\\x27 解码、closeParen/scanDouble、paren heredoc/case/timeout --', () => {
  // I1:新增 13 个高危命令代理
  for (const cmd of [
    'conhost cmd /c echo hi', 'forfiles /c "cmd /c echo"', 'wt new-tab', 'wmic process call create calc',
    'rundll32 shell32.dll,Control_RunDLL', 'regsvr32 /s a.dll', 'pcalua -a calc',
    'Invoke-CimMethod -ClassName Win32_Process -MethodName Create', 'icim -ClassName Win32_Process',
    'Invoke-WmiMethod -Class Win32_Process -Name Create', 'iwmi -Class Win32_Process',
    'Enter-PSSession -ComputerName srv', 'etsn srv',
  ]) {
    assert.equal(m.psCommandUnclear(cmd), true, `I1 psCommandUnclear 应拦截: ${cmd}`);
    assert.deepEqual(f4('PowerShell', cmd), [true, true, true, false], `I1 F4 应拦截: ${cmd}`);
  }
  // I1:ForEach-Object 隐式成员调用拦截 + 合法脚本块放行
  for (const cmd of [
    'Get-Item a.txt | ForEach-Object Delete',
    'Get-Item a.txt | foreach Delete',
    'Get-Item a.txt | % Delete',
    'Get-Item a.txt | ForEach-Object -MemberName Delete',
    'Get-Item a.txt | ForEach-Object "Delete"',
    'Get-Item a.txt | ForEach-Object ($m)',
  ]) {
    assert.equal(m.isNarrowConfirmCommand('PowerShell', B(cmd)), true, `I1 ForEach-Object 隐式成员应拦截: ${cmd}`);
  }
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Get-ChildItem | ForEach-Object { Get-Date }')), false);
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Get-ChildItem | ForEach-Object -Process { Get-Date }')), false);

  // I2:$'...' 十六进制/Unicode/八进制解码
  assert.deepEqual(f4('Bash', "find . $'\\x2ddelete'"), [true, true, true, true]);
  assert.deepEqual(f4('Bash', "find . $'\\x2dexec' rm {} +"), [true, true, true, true]);
  assert.deepEqual(f4('Bash', "find . $'\\055delete'"), [true, true, true, true]);
  assert.deepEqual(f4('Bash', "find . $'\\u002dexec' rm {} +"), [true, true, true, true]);

  // I3:closeParen 词首 # 注释与 scanDouble ${...} 嵌套双引号
  assert.deepEqual(f4('Bash', "echo $(echo # ) '\nr''m a.txt\n# '\n)"), [true, true, true, false]);
  assert.deepEqual(f4('Bash', 'echo "${x:-"\'"}" ; r\'\'m a.txt # \''), [true, true, true, false]);
  assert.deepEqual(f4('Bash', 'echo $(echo "${x:-")"}" ; r\'\'m a.txt)'), [true, true, true, false]);

  // I4:paren 内 heredoc、case...in x) 与 timeout -- 5
  assert.deepEqual(f4('Bash', "echo $(cat <<'EOF'\ndon't\nEOF\nfind . -name 'a;b' -de$(true)lete)"), [true, true, true, true]);
  assert.deepEqual(f4('Bash', 'echo "$(case x in x) echo "\'" ; find . -name \'a;b\' -de$(true)lete ;; esac)" # \''), [true, true, true, true]);
  assert.deepEqual(f4('Bash', 'echo "$(case x in x) r\'\'m a.txt ;; esac)"'), [true, true, true, false]);
  assert.deepEqual(f4('Bash', "timeout -- 5 $(printf '%s%s' fi nd) . -delete"), [true, true, true, true]);

  // 建议收口:PowerShell psFold 统一用于 isConfirmCommand / isHookConfirmCommand
  assert.equal(m.isHookConfirmCommand('PowerShell', B('rm -\u017f d')), true);
  assert.equal(m.isConfirmCommand('PowerShell', B('git pu\u017fh --force')), true);
});

check('安全审计二轮回归(F1-F5):防 O(n^4) DoS、相邻引号拼词、-d/1字符/dir、case esac 与 PS 点/引号/块注释方法调用', () => {
  // F1:10 层合法嵌套不误报
  const brace10 = 'echo ' + '"${x:-'.repeat(10) + 'hi' + '}"'.repeat(10);
  assert.deepEqual(f4('Bash', brace10), [false, false, false, false], '10 层合法 ${x:-"..."} 不应误报');
  const subst10 = 'echo ' + '"$('.repeat(10) + 'echo hi' + ')"'.repeat(10);
  assert.equal(m.isDangerousCommand('Bash', B(subst10)), false, '10 层合法 "$(...)" 不应误报危险');
  assert.deepEqual(f4('Bash', 'echo "$(echo "$(echo hi)")"'), [false, false, false, false], '3 层合法 "$(...)" 四函数全 false');

  // F2:相邻引号拼词含标准 '\'' 转义与混拼
  for (const cmd of [
    "bash -c 'find . -name '\\''a;b'\\'' -delete'",
    "sh -c 'find . -name '\\''a;b'\\'' -exec echo {} +'",
    "bash -c 'find . -name '\\''a;b'\\'' -de$(true)lete'",
    "bash -c 'find . $'\\''\\x2ddelete'\\'''",
    "bash -c 'find . '\"-name 'a;b' -delete\"",
    "eval 'find . -name '\\''a;b'\\'' -delete'",
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, true], `F2 应命中: ${cmd}`);
  }

  // F3:小写 -d 非带参谓词 + 谓词位 1 字符/dir 骨架命中 + 大写 -D/路径位 dir 零误报
  for (const cmd of [
    "find . -d $(printf '%s%s' -de lete)",
    'find . -d -de$(echo lete)',
    "find . $(printf '%s' -de)l$(printf '%s' ete)",
    "find . $(printf '%s%s' -ex ec)dir sh -c id {} +",
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, true], `F3 应命中: ${cmd}`);
  }
  for (const cmd of [
    'find -D stat $(pwd) -type f',
    'find "./$(app)dir" -type f',
    'find . -name "$(app)dir"',
    'find . x``y -print',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [false, false, false, false], `F3 防误报: ${cmd}`);
  }

  // F4:case 中非 cmdStart 的 esac(参数位与 a|esac 模式位)不得提前弹栈
  assert.deepEqual(
    f4('Bash', 'echo "$(case b in a) echo esac ;; b) echo "\'" ; r\\m a.txt ;; esac)" # \''),
    [true, true, true, false]
  );
  assert.deepEqual(
    f4('Bash', 'echo "$(case b in a) echo esac ;; b) echo "\'" ; find . -name "a;b" -de$(true)lete ;; esac)" # \''),
    [true, true, true, true]
  );
  assert.deepEqual(
    f4('Bash', 'echo "$(case b in a|esac) : ;; b) echo "\'" ; r\\m a.txt ;; esac)" # \''),
    [true, true, true, false]
  );
  assert.deepEqual(
    f4('Bash', 'echo "$(case b in a|esac) : ;; b) echo "\'" ; find . -name "a;b" -de$(true)lete ;; esac)" # \''),
    [true, true, true, true]
  );

  // F5:PowerShell 引号成员名、点后换行、点后块注释与 psDeleteMethod 强化
  for (const cmd of [
    'Write-Output $obj."InvokeScript"("r\\m a")',
    'Write-Output $obj.\'InvokeScript\'("r\\m a")',
    'Write-Output $obj.\nInvokeScript("r\\m a")',
    'Write-Output $obj.<# #>InvokeScript("r\\m a")',
    'Write-Output ($obj).\nInvokeScript("r\\m a")',
  ]) {
    assert.deepEqual(f4('PowerShell', cmd), [true, true, true, false], `F5 窄判据应拦截: ${cmd}`);
  }
  for (const cmd of [
    'Get-Item a.txt | ForEach-Object { $_.<# #>Delete() }',
    'Write-Output ($f)."Delete"()',
    "Write-Output ($f).'Delete'()",
    'Write-Output ($f).\nDelete()',
    "[IO.File]:: <# c #> \"Delete\" ('a.txt')",
  ]) {
    assert.deepEqual(f4('PowerShell', cmd), [true, true, true, true], `F5 删除方法应全红: ${cmd}`);
  }
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Get-ChildItem .\nGet-Date')), false, '合法目录点号+换行下条命令不误报');
  assert.equal(m.isDangerousCommand('PowerShell', B('Write-Output "a.delete-old()"')), false, 'delete-old 不应误判');
});

check('安全审计二轮回归(I1-I4 与建议 2/3):GNU find 省路径/双替换、skipDoubleSimple、innerParen heredoc、PS 代理与 ForEach 全段守卫', () => {
  // I1:GNU find 省略路径参数与双命令替换
  for (const cmd of [
    "$(printf '%s' find) . $(printf '%s%s' -de lete)",
    "find $(printf '%s' -)ok rm {} \\;",
    "find $(printf '%s' -)ex$(printf '%s' ec) rm {} +",
    "find $(printf '%s%s' -de lete)",
    "find -L $(printf '%s%s' -de lete)",
    "find $(printf '%s%s' -ex ec) rm {} + -print",
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, true], `I1 应命中: ${cmd}`);
  }
  for (const cmd of [
    "find $(git rev-parse --show-toplevel) -name '*.js'",
    'find `pwd` -type f',
    'find -L $(pwd) -type f',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [false, false, false, false], `I1 防误报: ${cmd}`);
  }

  // I2:skipDoubleSimple 支持双引号内 $(...) 与反引号,消除合法嵌套误报
  assert.deepEqual(f4('Bash', 'echo $(echo "$(echo \'"\')")'), [false, false, false, false]);
  assert.deepEqual(f4('Bash', 'echo $(echo "`echo hi`")'), [false, false, false, false]);

  // I3:innerParen 子 shell 内 heredoc 同步跳过
  assert.deepEqual(
    f4('Bash', "echo $( (cat <<'EOF'\ndon't\nEOF\n) ; find . -name \"a;b\" -de$(true)lete )"),
    [true, true, true, true]
  );

  // I4:PowerShell 执行代理补全 & ForEach-Object 全段守卫
  for (const cmd of [
    'Invoke-Item .', 'ii .', 'Add-Type -TypeDefinition x', 'msiexec /i a.msi', 'scriptrunner -appvscript a',
  ]) {
    assert.equal(m.psCommandUnclear(cmd), true, `I4 psCommandUnclear 应拦截: ${cmd}`);
    assert.deepEqual(f4('PowerShell', cmd), [true, true, true, false], `I4 F4 应拦截: ${cmd}`);
  }
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Get-Item a.txt | ForEach-Object -Begin {} Delete')), true);
  assert.equal(
    m.isNarrowConfirmCommand('PowerShell', B('Get-ChildItem | ForEach-Object -Begin { Write-Output a } -Process { Write-Output b }')),
    false
  );

  // 建议 2 & 3:scanDouble 反引号置 hasSubst + PS 非常规 Unicode 换行拦截
  assert.equal(m.bashCommandUnclear('echo "`date`" ; cat <<EOF\nhi\nEOF'), true);
  for (const cp of [0x0085, 0x2028, 0x2029]) {
    assert.equal(
      m.isNarrowConfirmCommand('PowerShell', B(`Write-Output ok${String.fromCharCode(cp)}bash -c x`)),
      true,
      `U+${cp.toString(16)} 应拦截`
    );
  }
});

check('安全审计三轮回归(4致命+4重要+2建议):closeParen $\'...\', case换行延续, ${var:-def}, dquoteRawLit弹栈, psDeleteMethod与别名注入', () => {
  // 致命 1:closeParen 识别 ANSI-C $'...'
  assert.deepEqual(
    f4('Bash', "echo $(( echo $'\\'' ) ; (r\"\"m -r\"\"f /tmp/x # '\n))"),
    [true, true, true, false]
  );

  // 致命 2:case 模式列表延续位 \n 不重置 cmdStart
  assert.deepEqual(
    f4('Bash', 'echo "$(case b in (a|\nesac) : ;; (b) echo "\'" ; r\'\'m a.txt ;; esac)" # \''),
    [true, true, true, false]
  );
  assert.deepEqual(
    f4('Bash', 'echo "$(case b in (a|\nesac) : ;; (b) echo "\'" ; find . -name "a;b" -de$(true)lete ;; esac)" # \''),
    [true, true, true, true]
  );

  // 致命 3:${var:-default} 参数默认值/替换运算符按 hasSubExp 标记,纯变量保持零误报
  for (const cmd of [
    'find . -d${x:-el}ete',
    'find . ${x:--de}${x:-lete}',
    'find . -ex${x:-ec} sh -c id {} +',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, true], `R3-F3 应命中: ${cmd}`);
  }
  for (const cmd of [
    'find . -mtime -${DAYS}',
    'find . -name "${PREFIX}*.js"',
    'find "$DIR" -type f -name \'*.js\'',
    'find . -size -${N}k',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [false, false, false, false], `R3-F3 防误报: ${cmd}`);
  }

  // 致命 4:dquoteRawLit 与 wordJoined 同步弹栈 closed.hadSub
  assert.deepEqual(
    f4('Bash', "bash -c \"find . -name 'a;b' ${A:-$(printf '%s%s' -de lete)}\""),
    [true, true, true, true]
  );
  assert.deepEqual(
    f4('Bash', "bash -c \"find . -name 'a;b' -ex${A:-$(echo ec)} rm {} +\""),
    [true, true, true, true]
  );

  // 重要 2:PowerShell 别名/函数注入拦截 + New-Item 正常文件零误报
  for (const cmd of [
    'Set-Alias x bash', 'sal x bash', 'New-Alias x bash', 'nal x bash',
  ]) {
    assert.equal(m.psCommandUnclear(cmd), true, `R3-I2 psCommandUnclear 应拦截: ${cmd}`);
    assert.deepEqual(f4('PowerShell', cmd), [true, true, true, false], `R3-I2 F4 应拦截: ${cmd}`);
  }
  for (const cmd of [
    'New-Item Function:x -Value { Get-Date }',
    'Set-Item Function:Get-Date { Get-Date }',
    "Set-Item 'Alias:ls' Get-Date",
    'Set-Item "Function:x" { Get-Date }',
  ]) {
    assert.equal(m.isNarrowConfirmCommand('PowerShell', B(cmd)), true, `R3-I2 provider 注入应拦截: ${cmd}`);
  }
  assert.deepEqual(f4('PowerShell', 'New-Item -ItemType File a.txt'), [false, false, false, false]);

  // 重要 3:sawCmdPosSubExp 首参纯替换 + pendingFindPathSubExp 遇 \; / + 立即命中
  assert.deepEqual(f4('Bash', "$(printf '%s' find) $(printf '%s%s' -de lete)"), [true, true, true, true]);
  assert.deepEqual(f4('Bash', "find $(printf '%s%s' -ex ec) sh -c id \\; -print"), [true, true, true, true]);
  assert.deepEqual(f4('Bash', "find $(printf '%s%s' -ex ec) sh -c id + -print"), [true, true, true, true]);

  // 重要 4:psDeleteMethod 行注释 #、双引号去反引号、.Invoke(
  for (const cmd of [
    '$f. # comment\nDelete()',
    '[IO.File]::"De`lete"(\'a.txt\')',
    "[IO.File]::Delete.Invoke('a.txt')",
    '[IO.File]::"Delete"."In`voke"(\'a.txt\')',
  ]) {
    assert.deepEqual(f4('PowerShell', cmd), [true, true, true, true], `R3-I4 删除方法应全红: ${cmd}`);
  }

  // 建议 1:commandUnclear 顶层裸反引号补置 sawSubst = true
  assert.equal(m.bashCommandUnclear('echo `date` ; cat <<EOF\nhi\nEOF'), true);
});

check('安全审计四轮回归(4致命+2重要+2建议):顶层${...}注释、裸{不压innerBrace、closeParen ${...}/$(、PS provider四处、psDeleteMethod链式点号、find首参只读路径与超深fail-closed', () => {
  // 致命 1:commandUnclear 顶层追踪 ${...} 边界,禁止 # 触发注释 + 未闭合 fail-closed + 正常展开零误报
  assert.deepEqual(f4('Bash', 'echo ${x:- # } ; r""m -r""f /tmp/x'), [true, true, true, false]);
  assert.deepEqual(f4('Bash', 'echo ${x:-unclosed'), [true, true, true, false]);
  for (const cmd of [
    'echo ${HOME}',
    'echo ${x:-default}',
    'echo ${x:-a b}',
    'echo "${DIR}/file"',
    'echo ${x:-"}"}',
    'echo ${x:-${y:-z}}',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [false, false, false, false], `R4-F1 正常展开防误报: ${cmd}`);
  }

  // 致命 2:scanDouble / skipDoubleSimple / buildExpansionMaps 对 ${...} 内裸 '{' 不压 innerBrace
  assert.deepEqual(f4('Bash', 'echo "${x:-{}" ; r""m -r""f /tmp/x # "}"'), [true, true, true, false]);
  assert.deepEqual(f4('Bash', 'echo "${x:-{}" ; find . -name "a;b" -de$(true)lete # "}"'), [true, true, true, true]);
  assert.deepEqual(f4('Bash', 'echo $(echo "${x:-{}" ; r""m -r""f /tmp/x # "}")'), [true, true, true, false]);

  // 致命 3:closeParen 追踪 ${...} 与 case 模式内 $(...) 强制进内层括号
  assert.deepEqual(f4('Bash', 'echo "$(echo ${x:-)} \'"\' ; r""m -r""f /tmp/x ; echo \'"\' )"'), [true, true, true, false]);
  assert.deepEqual(f4('Bash', 'echo "$(case a in $(echo a)) \'"\' ; r""m -r""f /tmp/x ; echo \'"\' ;; esac)"'), [true, true, true, false]);

  // 致命 4:PowerShell Function:/Alias: provider 注入(独立驱动器、白名单、双引号反引号、Unicode 折叠)
  for (const cmd of [
    'New-Item -Path Alias: -Name g -Value iex',
    'Set-Item Alias:ls bash',
    "Set-Item 'Alias:ls' bash",
    'Copy-Item Alias:iex Alias:g',
    'Set-Item "Ali`as:g" "i`ex" ; g "r`m a"',
    'New-Item -Path Alias: -Name g -Value iex ; g "r`m a"',
    'Set-Item Al\u0131as:g iex ; g "r`m a"',
    'Set-Item Alia\u017f:g iex ; g "r`m a"',
    'Set-Item Microsoft.PowerShell.Core\\Function:x { Get-Date }',
  ]) {
    assert.equal(m.psCommandUnclear(cmd), true, `R4-F4 psCommandUnclear 应拦截: ${cmd}`);
    assert.deepEqual(f4('PowerShell', cmd), [true, true, true, false], `R4-F4 F4 应拦截: ${cmd}`);
  }
  for (const cmd of [
    'New-Item -ItemType File a.txt',
    'Get-ChildItem C:\\Users\\alice\\file.txt',
    'Write-Output myfunction:foo',
  ]) {
    assert.deepEqual(f4('PowerShell', cmd), [false, false, false, false], `R4-F4 防误报: ${cmd}`);
  }

  // 重要 1:psDeleteMethod 推进游标不越过紧随其后的 '.' 链式点号
  assert.deepEqual(f4('PowerShell', 'Get-Item a.txt | ForEach-Object { $_.<#c#>.Delete() }'), [true, true, true, true]);
  assert.equal(m.isDangerousCommand('PowerShell', B('.<#c#>.Delete()')), true);

  // 重要 2:GNU find 省略路径首参纯替换不得被 -print / -type f 洗白,且只读路径查询保持零误报
  for (const cmd of [
    "find $(printf '%s%s' -de lete) -print",
    "find $(printf '%s%s' -de lete) -type f",
    "find -L $(printf '%s%s' -de lete) -print",
    'find $(echo -delete) -type f',
    'find $(dirname -- -delete/a) -type f',
    'find $(git rev-parse --sq-quote -delete) -type f',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, true], `R4-I2 应拦截: ${cmd}`);
  }
  for (const cmd of [
    "find $(git rev-parse --show-toplevel) -name '*.js'",
    'find `pwd` -type f',
    'find -L $(pwd) -type f',
    'find -D stat $(pwd) -type f',
    'find $(dirname ./src/a.js) -type f',
    'find $(dirname /tmp/foo/bar) -type f',
    'find $(realpath .) -name "*.md"',
    'find $(realpath -e ./src) -type f',
    'find $(readlink -f .) -type f',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [false, false, false, false], `R4-I2 只读路径查询防误报: ${cmd}`);
  }

  // 建议 1:case 模式内 @(a) extglob 不误判为可选前导 '('
  assert.deepEqual(
    f4('Bash', 'echo "$(case a in @(a)) \'"\' ; find . -name \'a;b\' -de$(true)lete ; echo \'"\' ;; esac)"'),
    [true, true, true, true]
  );

  // 建议 2:超过 FIND_MAX_RECURSE_DEPTH(3) 深层引号嵌套含 find 时 fail-closed
  assert.deepEqual(
    f4('Bash', "bash -c \"sh -c 'zsh -c \\\"dash -c \\\\\\\"find . -name a;b -delete\\\\\\\"\\\"'\""),
    [true, true, true, true]
  );
});

check('安全审计五轮回归(4致命+1重要+1建议):isSafeReadOnlyPathSub白名单、双引号反引号反转义、case三失步、PS插值/Unicode/PSDrive与.delete.Delete()', () => {
  // 致命 1:isSafeReadOnlyPathSub 严格白名单(拦截引号/转义/ANSI-C/变量/未授权选项)
  for (const cmd of [
    "find $(dirname -- -de'l'ete/a) -type f",
    'find $(dirname -- -de\\lete/a) -type f',
    "find $(dirname -- $'\\x2ddelete/a') -type f",
    "x=-de'l'ete/a ; find $(dirname -- $x) -type f",
    "find $(dirname -- -ex'e'c/a) r''m {} +",
    'find $(dirname "$0") -type f',
    'find $(readlink ./a) -type f',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, true], `R5-F1 应拦截: ${cmd}`);
  }

  // 致命 2:双引号内反引号对 \" 反转义
  assert.deepEqual(
    f4('Bash', 'echo "`echo "hello \\" ; r\'\'m -r\'\'f /tmp/x # "`"'),
    [true, true, true, false]
  );

  // 致命 3:case 状态机三处失步(带 depth 的 caseStack、{ case ... } 与 time / time -p / coproc)
  assert.deepEqual(
    f4('Bash', 'echo "$(case b in a(x)|esac) : ;; b) echo \'"\' ; r\'\'m -r\'\'f /tmp/x ; echo \'"\' ;; esac)"'),
    [true, true, true, false]
  );
  assert.deepEqual(
    f4('Bash', 'echo "$({ case b in b) echo \'"\' ; find . -name \'a;b\' -de$(true)lete ; echo \'"\' ;; esac; })"'),
    [true, true, true, true]
  );
  assert.deepEqual(
    f4('Bash', 'echo "$(time case b in b) echo \'"\' ; r\'\'m -r\'\'f /tmp/x ; echo \'"\' ;; esac)"'),
    [true, true, true, false]
  );
  assert.deepEqual(
    f4('Bash', 'echo "$(time -p case b in b) echo \'"\' ; r\'\'m -r\'\'f /tmp/x ; echo \'"\' ;; esac)"'),
    [true, true, true, false]
  );
  assert.deepEqual(
    f4('Bash', 'echo "$(coproc case b in b) echo \'"\' ; r\'\'m -r\'\'f /tmp/x ; echo \'"\' ;; esac)"'),
    [true, true, true, false]
  );

  // 致命 4:PowerShell provider 防护三路绕过(双引号插值+冒号、PS 7 `u{H...}、New-PSDrive/Import-Alias 与 ::双引号插值/Unicode)
  for (const cmd of [
    'Set-Item "Ali${z}s:g" iex ; g "r`m a.txt"',
    'Set-Item "Ali$(Write-Output a)s:g" iex ; g "r`m a.txt"',
    'Set-Item "Ali`u{61}s:g" "i`u{65}x" ; g "r`u{6d} a.txt"',
    "New-PSDrive -Name a -PSProvider Alias -Root '' ; Set-Item a:g iex ; g \"r`m a.txt\"",
    "New-PSDrive -Name a -PSProvider Alias -Root ''",
    'ndr -Name a -PSProvider Alias -Root x',
    'mount -Name a -PSProvider Alias -Root x',
    'Import-Alias a.txt',
    'ipal a.txt',
  ]) {
    assert.deepEqual(f4('PowerShell', cmd), [true, true, true, false], `R5-F4 应拦截: ${cmd}`);
  }
  assert.deepEqual(f4('PowerShell', '[IO.File]::"De`u{6c}ete"(\'a.txt\')'), [true, true, true, true]);
  assert.deepEqual(f4('PowerShell', '[IO.File]::"De${z}lete"(\'a.txt\')'), [true, true, true, true]);
  assert.deepEqual(f4('PowerShell', '[IO.File]::"De${z}te"(\'a.txt\')'), [true, true, true, true]);
  // 合法双引号插值防误报
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Write-Output "val=$(Get-Date)"')), false);
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Write-Output "time: $(Get-Date)"')), false);

  // 重要 1:.delete.Delete() 与 .delete.<#c#>Delete() 不跳过第二个 '.'
  assert.deepEqual(f4('PowerShell', '$x.delete.Delete()'), [true, true, true, true]);
  assert.deepEqual(f4('PowerShell', '$x.delete.<#c#>Delete()'), [true, true, true, true]);

  // 建议 1:recurseFind 超深(4 层嵌套 heredoc + 引号)即使内层不含明文 find 也直接 fail-closed
  assert.deepEqual(
    f4('Bash', "bash <<EOF1\nbash <<EOF2\nbash <<EOF3\nbash -c 'echo $x'\nEOF3\nEOF2\nEOF1\n"),
    [true, true, true, true]
  );
  // 2 层无害嵌套不触发危险命令误报
  assert.equal(
    m.isDangerousCommand('Bash', B("bash <<EOF1\nbash -c 'echo ok'\nEOF1\n")),
    false
  );
});

check('安全审计六轮回归(4致命+1重要+1建议):禁~与--git-dir、case三收口、PS写路径插值与psDeleteMethod引号/子表达式', () => {
  // 致命 1 + 重要 1:isSafeReadOnlyPathSub 禁止 ~ 与 --git-dir / --git-common-dir
  for (const cmd of [
    'HOME=". -delete" ; find $(dirname ~/a) -type f',
    'HOME=". -delete" ; find $(realpath -m ~) -type f',
    'GIT_DIR=-delete ; find $(git rev-parse --git-dir) -type f',
    'GIT_COMMON_DIR=-delete ; find $(git rev-parse --git-common-dir) -type f',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, true], `R6-F1/I1 应命中: ${cmd}`);
  }
  // 合法只读路径查询防误报(T19 回归)
  for (const cmd of [
    "find $(git rev-parse --show-toplevel) -name '*.js'",
    'find $(pwd) -type f',
    'find $(dirname /tmp/a/b) -type f',
    'find $(realpath -m ./src) -type f',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [false, false, false, false], `R6-F1 合法路径不应误报: ${cmd}`);
  }

  // 致命 2:Bash case 状态机三处收口
  assert.deepEqual(
    f4('Bash', 'echo "$(case case in case) r\'\'m -r\'\'f /tmp/x ;; esac)"'),
    [true, true, true, false]
  );
  assert.deepEqual(
    f4('Bash', 'echo "$(case x in x) : ;; case) r\'\'m -r\'\'f /tmp/x ;; esac)"'),
    [true, true, true, false]
  );
  assert.deepEqual(
    f4('Bash', 'echo "$(coproc foo case b in b) r\'\'m -r\'\'f /tmp/x ;; esac)"'),
    [true, true, true, false]
  );
  assert.deepEqual(
    f4('Bash', 'echo "$(f() case b in b) echo \'"\' ; find . -name \'a;b\' -de$(true)lete ; echo \'"\' ;; esac; f)"'),
    [true, true, true, true]
  );
  assert.deepEqual(
    f4('Bash', 'echo "$(case b in b)\necho \'"\' ; r\'\'m -r\'\'f /tmp/x ; echo \'"\' ;; esac)"'),
    [true, true, true, false]
  );
  // header 态换行不重置 cmdStart(避免 case\ncase in 误压两层)
  assert.deepEqual(
    f4('Bash', 'echo "$(case\ncase\nin case) r\'\'m -r\'\'f /tmp/x ;; esac)"'),
    [true, true, true, false]
  );

  // 致命 3 + 建议 1:PowerShell provider 写/切路径类 cmdlet 统一拦截含插值双引号
  for (const cmd of [
    'Set-Item "Alias$(Write-Output \':\')g" "Re`move-Item" ; g a.txt',
    'Set-Item "Alias$(Write-Output \':g\')" "i`ex" ; g "r`m -rf a"',
    'Set-Variable x \':\' ; Set-Item "Alias${x}g" "Re`move-Item" ; g a.txt',
    'Set-Item "Ali${z}s:a b" iex',
    'New-Item -Path "Alias${x}g" -Value iex',
    'Set-Location "Alias${x}"',
    'Set-Item ("Alias${x}g") iex',
  ]) {
    assert.deepEqual(f4('PowerShell', cmd), [true, true, true, false], `R6-F3 应拦截: ${cmd}`);
  }
  // 防误报:非写/切路径类 cmdlet 的正常双引号插值,以及写路径类 cmdlet 无插值双引号
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Write-Output "val=$(Get-Date)"')), false);
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Write-Output "time: $(Get-Date)"')), false);
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('New-Item -ItemType File "plain.txt"')), false);
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Set-Location "C:\\Users\\demo"')), false);

  // 致命 4:psDeleteMethod 跳过引号内假注释、未闭合块注释不提前退出、支持 $(...) 且去 92B 截断
  const longVar = 'a'.repeat(120);
  for (const cmd of [
    "Write-Output '.<#' ; [IO.File]::Delete('a.txt')",
    "Write-Output '.#' ; [IO.File]::Delete('a.txt')",
    "Write-Output '.<#' ; [IO.File]::Delete('a.txt') ; Write-Output '#>'",
    'Write-Output ".<#" ; [IO.File]::Delete(\'a.txt\')',
    'Write-Output ".#" ; [IO.File]::Delete(\'a.txt\')',
    'Write-Output "$([IO.File]::Delete(\'a.txt\'))"',
    '[IO.File]::"De$(\'l\')ete"(\'a.txt\')',
    `[IO.File]::"De\${${longVar}}lete"('a.txt')`,
  ]) {
    assert.deepEqual(f4('PowerShell', cmd), [true, true, true, true], `R6-F4 应全部命中(含危险判据): ${cmd}`);
  }
});

check('安全审计七轮回归(4致命+1重要+1建议):IFS/GIT路径污染、内层括号与悬空case、PS写命令$(...)与here-string/限定变量/成员内子表达式', () => {
  // 致命 1:IFS / GIT_WORK_TREE / GIT_DIR 污染与 - 开头路径段拦截
  for (const cmd of [
    'IFS=/ ; find $(dirname ./-exec/a) rm {} +',
    'IFS=: ; find $(dirname ./:-exec/a) rm {} +',
    'IFS=/ ; find $(realpath -m ./-exec) rm {} +',
    'GIT_WORK_TREE=". -exec" GIT_DIR=.git ; find $(git rev-parse --show-toplevel) rm {} +',
    'GIT_DIR="/tmp/a -exec" ; find $(git rev-parse --absolute-git-dir) rm {} +',
    'GIT_WORK_TREE=-delete ; find "$(git rev-parse --show-toplevel)" -type f',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, true], `R7-F1 应命中: ${cmd}`);
  }
  // 合法单条简单只读路径查询防误报(T19 回归)
  for (const cmd of [
    "find $(git rev-parse --show-toplevel) -name '*.js'",
    'find $(pwd) -type f',
    'find $(dirname /tmp/repo/sub_dir/file.js) -type f',
    'find $(realpath -m ./my_app/src) -type f',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [false, false, false, false], `R7-F1 合法路径不应误报: ${cmd}`);
  }

  // 致命 2:内层 (...) 仅命令首子 shell 或 ident() 恢复 cmdStart,且退出 $(...) 前禁止悬空 caseStack
  assert.deepEqual(
    f4('Bash', 'echo "$(echo <(true) case in x) echo a" ; r\'\'m -r\'\'f /tmp/x # ")"'),
    [true, true, true, false]
  );
  assert.deepEqual(
    f4('Bash', 'echo "$(echo >(true) case in x) echo a" ; r\'\'m -r\'\'f /tmp/x # ")"'),
    [true, true, true, false]
  );
  assert.deepEqual(
    f4('Bash', 'echo "$(echo <(true) case in x) echo \'" ; find . -name "a;b" -de$(true)lete # \')"'),
    [true, true, true, true]
  );
  assert.deepEqual(
    f4('Bash', 'echo "$(coproc echo case in x) echo a" ; r\'\'m -r\'\'f /tmp/x # ")"'),
    [true, true, true, true]
  );
  assert.deepEqual(
    f4('Bash', 'echo "$(coproc echo case in x) echo \'" ; find . -name "a;b" -de$(true)lete # \')"'),
    [true, true, true, true]
  );

  // 致命 3:PowerShell $(...) / @(...) 继承 inProviderMutateStmt,补齐 copy/move/Set-Variable 等写命令
  for (const cmd of [
    'Set-Variable x \':\' ; Copy-Item $("Alias${x}iex") $("Alias${x}g") ; g "Re$(Write-Output m)ove-Item a.txt"',
    'Set-Variable x \':\' ; Set-Item $("Alias${x}g") "iex"',
    'Set-Variable x \':\' ; Set-Item $("Ali${x}s:a b") iex',
    'Set-Variable x \':\' ; copy "Alias${x}iex" "Alias${x}g" ; g "Re$(Write-Output m)ove-Item a.txt"',
    'Set-Variable x \':\' ; move "Alias${x}iex" "Alias${x}g"',
    'Set-Variable p "Alias$(Write-Output \':\')iex" ; Set-Variable q "Alias$(Write-Output \':\')g" ; Copy-Item $p $q ; g "Re$(Write-Output m)ove-Item a.txt"',
  ]) {
    assert.deepEqual(f4('PowerShell', cmd), [true, true, true, false], `R7-F3 应拦截: ${cmd}`);
  }
  // 合法非插值写命令与 T06/T07 防误报
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B("Set-Variable x 'plain'")), false);
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Copy-Item "a.txt" "b.txt"')), false);
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Write-Output "val=$(Get-Date)"')), false);
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Write-Output "time: $(Get-Date)"')), false);

  // 致命 4 + 重要 1 + 建议 1:here-string、限定作用域变量与含 $(...) 成员名不跳过
  for (const cmd of [
    "Write-Output @'\n'\n'@ ; [IO.File]::Delete('a.txt')",
    "Write-Output @\"\n\"\n\"@ ; [IO.File]::Delete('a.txt') ; # \"",
    "Write-Output @\"\n$([IO.File]::Delete('a.txt'))\n\"@",
    '[IO.File]::"Delete$env:x"(\'a.txt\')',
    '[IO.File]::"Delete$global:x"(\'a.txt\')',
    '$x."Delete$([IO.File]::Delete(\'a.txt\'))"',
    '$x.Delete."inv$([IO.File]::Delete(\'a.txt\'))"',
  ]) {
    assert.deepEqual(f4('PowerShell', cmd), [true, true, true, true], `R7-F4 应全部命中(含危险判据): ${cmd}`);
  }
});

check('安全审计八轮回归(5致命+2重要):结构化封闭find路径、f ()/function/任意层悬空case、PS词中裸引号/反引号转义、全局provider写协同与续行/here-string/短骨架', () => {
  // 致命 1:结构化封闭前提(唯一单条简单 find + 路径禁 '-')
  for (const cmd of [
    'IFS+=_ ; find $(dirname ./_-exec/b) sh -c id {} +',
    'printf -v IFS _ ; find $(dirname ./_-exec/b) sh -c id {} +',
    'read IFS <<< _ ; find $(dirname ./_-exec/b) sh -c id {} +',
    'export GIT_WORK_TREE GIT_DIR ; printf -v GIT_WORK_TREE ". -exec" ; printf -v GIT_DIR .git ; find $(git rev-parse --show-toplevel) sh -c id {} +',
    'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.worktree GIT_CONFIG_VALUE_0=". -exec" ; find $(git rev-parse --show-toplevel) sh -c id {} +',
    'mkdir -p "a -delete" ; cd "a -delete" ; find $(pwd) -type f',
    'GIT_CONFIG_COUNT=1 find $(git rev-parse --show-toplevel) -type f',
    'find $(dirname ./a-exec/b) -type f',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, true], `R8-F1 应命中: ${cmd}`);
  }
  // 单条简单 find T19 合法正例防误报
  for (const cmd of [
    "find $(git rev-parse --show-toplevel) -name '*.js'",
    'find `pwd` -type f',
    'find -L $(pwd) -type f',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [false, false, false, false], `R8-F1 合法单条 find 不应误报: ${cmd}`);
  }

  // 致命 2 + 重要 1:f ()、function 关键字与任意层子括号退出悬空 caseStack
  assert.deepEqual(
    f4('Bash', 'echo "$(f () case b in b) echo \'"\' ; r\'\'m -r\'\'f /tmp/x ; echo \'"\' ;; esac; f)"'),
    [true, true, true, false]
  );
  assert.deepEqual(
    f4('Bash', 'echo "$(function f() case b in b) echo \'"\' ; r\'\'m -r\'\'f /tmp/x ; echo \'"\' ;; esac; f)"'),
    [true, true, true, false]
  );
  assert.deepEqual(
    f4('Bash', 'echo "$(function f () case b in b) echo \'"\' ; r\'\'m -r\'\'f /tmp/x ; echo \'"\' ;; esac; f)"'),
    [true, true, true, false]
  );
  assert.deepEqual(
    f4('Bash', 'echo "$(function f { case b in b) echo \'"\' ; r\'\'m -r\'\'f /tmp/x ; echo \'"\' ;; esac; }; f)"'),
    [true, true, true, false]
  );
  assert.deepEqual(
    f4('Bash', 'echo "$(f () case b in b) echo \'"\' ; find . -name "a;b" -de$(true)lete ; echo \'"\' ;; esac; f)"'),
    [true, true, true, true]
  );
  const danglingInnerCase = 'echo "$( (coproc echo case) ; (echo in x) )echo " ; r\'\'m -r\'\'f /tmp/x # " ; ( ; esac ) )"';
  assert.equal(m.bashCommandUnclear(danglingInnerCase), true);
  assert.deepEqual(f4('Bash', danglingInnerCase), [true, true, true, true]);

  // 致命 3:PowerShell 参数位词中裸引号(a'/a")与 code 帧反引号转义
  for (const cmd of [
    "Write-Output a' ; [IO.File]::Delete('a.txt') ; # '",
    'Write-Output a" ; [IO.File]::Delete(\'a.txt\') ; # "',
    "Write-Output `' ; [IO.File]::Delete('a.txt') ; Write-Output `'",
    'Write-Output `" ; [IO.File]::Delete(\'a.txt\') ; # "',
    "Write-Output `<# ; [IO.File]::Delete('a.txt') ; Write-Output '#>'",
    "Write-Output `@'\n[IO.File]::Delete('a.txt')\n'@",
    'Write-Output `@"\n[IO.File]::Delete(\'a.txt\')\n"@',
  ]) {
    assert.deepEqual(f4('PowerShell', cmd), [true, true, true, true], `R8-F3 危险判据应命中: ${cmd}`);
  }
  assert.deepEqual(
    f4('PowerShell', "Write-Output a' ; bash -c x ; # '"),
    [true, true, true, false]
  );

  // 致命 4:PowerShell provider 写保护(整条命令协同 + 帧继承不被内部 ; 清除)
  for (const cmd of [
    'Copy-Item $(; Write-Output "Alias$(Write-Output \':\')iex") $(; Write-Output "Alias$(Write-Output \':\')g") ; g "Re$(Write-Output m)ove-Item a.txt"',
    'Write-Output "Alias$(Write-Output \':\')g" | ForEach-Object { Set-Item $_ iex } ; g "Re$(Write-Output m)ove-Item a.txt"',
    'Write-Output "Alias$(Write-Output \':\')iex" -OutVariable p ; Write-Output "Alias$(Write-Output \':\')g" -OutVariable q ; Copy-Item $p $q ; g "Re$(Write-Output m)ove-Item a.txt"',
    'Get-Date | ForEach-Object { $p = Write-Output "Alias$(Write-Output \':\')iex" ; $q = Write-Output "Alias$(Write-Output \':\')g" ; Copy-Item $p $q ; g "Re$(Write-Output m)ove-Item a.txt" }',
  ]) {
    assert.deepEqual(f4('PowerShell', cmd), [true, true, true, false], `R8-F4 应拦截: ${cmd}`);
  }
  // 正常非写命令含插值双引号、写命令无插值双引号不误报
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Write-Output "val=$(Get-Date)"')), false);
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Write-Output "time: $(Get-Date)"')), false);
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('New-Item -ItemType File "plain.txt"')), false);

  // 致命 5 + 重要 2:反引号续行、psSkipParenExpr here-string、${...} 反引号转义与插值短骨架
  for (const cmd of [
    "[IO.File]::Delete`\n('a.txt')",
    "[IO.File]::`\nDelete('a.txt')",
    "$f.Delete`\n()",
    "[IO.File]::\"De$(@'\n'\n)\n'@ | Out-Null ; 'l')ete\"('a.txt')",
    "[IO.File]::\"De$(@\"\n\"\n)\n\"@ | Out-Null ; 'l')ete\"('a.txt')",
    '[IO.File]::"Delete${a`}b}"(\'a.txt\')',
    '[IO.File]::"De$(\'lete\')"(\'a.txt\')',
    '[IO.File]::"D$(\'elete\')"(\'a.txt\')',
  ]) {
    assert.deepEqual(f4('PowerShell', cmd), [true, true, true, true], `R8-F5/I2 应全部命中(含危险判据): ${cmd}`);
  }
  // 非目标短骨架普通变量插值不误报(含 $( 的动态双引号成员调用已于十五轮致命 3 统一保守拦截)
  assert.equal(m.isDangerousCommand('PowerShell', B('$obj."Get$name"()')), false);
});

check('安全审计九轮回归(5致命+1重要):谓词位未引号拆词、撤销dir豁免、case三修净、PS写命令禁动态参数与显式inBareWord状态机', () => {
  // 致命 1:find 全参数位(路径/谓词/带值谓词值位)未引号展开拆词
  for (const cmd of [
    "find . -type $(printf '%s %s%s' f -de lete)",
    "find . -type $(printf '%s %s%s' f -ex ec) sh -c id {} +",
    "find -D $(printf '%s %s%s' stat -de lete)",
    "find ./$(printf 'a -delete ')dir -type f",
    "find $(printf 'a -delete ')src -type f",
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, true], `R9-F1 应命中: ${cmd}`);
  }
  // T18/T19 双引号与纯变量/真算术合法正例防误报
  for (const cmd of [
    'find . -mtime +$DAYS',
    'find . -mtime "-$(cat days.txt)"',
    'find "./$(app)dir" -type f',
    'find . -name "${PREFIX}*"',
    'find . -maxdepth $((1+1))',
    'find . -name "$(date +%F)*.log"',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [false, false, false, false], `R9-F1 合法谓词/路径参数不应误报: ${cmd}`);
  }

  // 致命 5:撤销 GNU find 省略路径首参未知命令替换的 skeleton !== 'dir' 豁免
  assert.deepEqual(
    f4('Bash', "find $(printf '%s%s' -ex ec)dir sh -c id {} +"),
    [true, true, true, true]
  );
  assert.deepEqual(
    f4('Bash', "$(printf '%s' find) $(printf '%s%s' -ex ec)dir sh -c id {} +"),
    [true, true, true, true]
  );

  // 致命 2:Bash case 状态机三处修净(functionx、a-b()、function a-b {、$((case ...); ...))
  assert.deepEqual(
    f4('Bash', 'echo "$(true || functionx f case x in x) echo " ; r\'\'m -r\'\'f /tmp/x ; echo " ;; esac)" ""'),
    [true, true, true, false]
  );
  assert.deepEqual(
    f4('Bash', 'echo "$(a-b() case b in b) echo " # " ; r\'\'m -r\'\'f /tmp/x ; echo " " ;; esac; a-b)"'),
    [true, true, true, false]
  );
  assert.deepEqual(
    f4('Bash', 'echo "$(a-b() case b in b) echo " # " ; find . -name "a;b" -de$(true)lete ; echo " " ;; esac; a-b)"'),
    [true, true, true, true]
  );
  assert.deepEqual(
    f4('Bash', 'echo "$(function a-b { case b in b) echo " # " ; r\'\'m -r\'\'f /tmp/x ; echo " " ;; esac; }; a-b)"'),
    [true, true, true, false]
  );
  assert.deepEqual(
    f4('Bash', 'echo "$((case b in b) echo x ;; esac); echo " # " ; find . -name "a;b" -de$(true)lete ; echo " ")"'),
    [true, true, true, true]
  );

  // 致命 3:PowerShell provider 写命令严格禁止动态参数(括号/变量/脚本块/管道右侧)
  for (const cmd of [
    "Set-Variable a 'Alias' ; Set-Variable c ':' ; Set-Variable r 'Re' ; Copy-Item ($a + $c + 'iex') ($a + $c + 'g') ; g ($r + 'move-Item a.txt')",
    "Write-Output 'Alias' | ForEach-Object { Copy-Item ($_ + ':' + 'iex') ($_ + ':' + 'g') } ; Write-Output 'Re' | ForEach-Object { g ($_ + 'move-Item a.txt') }",
    "Write-Output 'Alias:g' | Set-Item -Value iex",
  ]) {
    assert.deepEqual(f4('PowerShell', cmd), [true, true, true, false], `R9-F3 应拦截: ${cmd}`);
  }
  // 合法顶层纯字面写命令防误报(T06 回归)
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('New-Item -ItemType File a.txt')), false);
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Copy-Item a.txt b.txt')), false);
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Move-Item a.txt b.txt')), false);

  // 致命 4:PowerShell 显式 inBareWord 状态机(a+' / a.' / a:' / a=' / a+" / a@'\n / ` #)
  for (const cmd of [
    'Write-Output a+\' ; [IO.File]::Delete("a.txt") ; # \'',
    'Write-Output a.\' ; [IO.File]::Delete("a.txt") ; # \'',
    'Write-Output a:\' ; [IO.File]::Delete("a.txt") ; # \'',
    'Write-Output a=\' ; [IO.File]::Delete("a.txt") ; # \'',
    'Write-Output a+" ; [IO.File]::Delete("a.txt") ; # "',
    "Write-Output a@'\n[IO.File]::Delete('a.txt')\n'@",
    "Write-Output ` # ; [IO.File]::Delete('a.txt')",
  ]) {
    assert.deepEqual(f4('PowerShell', cmd), [true, true, true, true], `R9-F4 危险判据应命中: ${cmd}`);
  }
  assert.deepEqual(
    f4('PowerShell', "Write-Output a+' ; bash -c x ; # '"),
    [true, true, true, false]
  );
  // T07 与合法逗号列表防误报
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B("Write-Output 'a','b'")), false);
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B("Get-Process | Where-Object { $_.Name -eq 'node' }")), false);
});

check('安全审计十轮回归(4致命+2重要+1建议):谓词!hasAnyExp、函数名反排除与arith注释/heredoc、PS写路径三收口、inBareWord四收口与env -C', () => {
  // 致命 1:带值谓词/-D 必须满足 !hasAnyExp 且精确匹配
  for (const cmd of [
    'find . -not "-$(printf no)user" "$(printf \'%s%s\' -de lete)"',
    'find . -not "-$(printf no)group" "$(printf \'%s%s\' -ex ec)" sh -c id {} +',
    'x=no ; find . -not "-${x}user" "$(printf \'%s%s\' -de lete)"',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, true], `R10-F1 应命中: ${cmd}`);
  }

  // 致命 2:函数名反向排除元字符(a%b / a,b) + arith 帧词首 # 注释与 heredoc(不误伤 $(( 1 << 2 )))
  assert.deepEqual(
    f4('Bash', 'echo "$(a%b() case b in b) echo " # " ; r\'\'m -r\'\'f /tmp/x ; echo " " ;; esac; a%b)"'),
    [true, true, true, false]
  );
  assert.deepEqual(
    f4('Bash', 'echo "$(a,b() case b in b) echo " # " ; r\'\'m -r\'\'f /tmp/x ; echo " " ;; esac; a,b)"'),
    [true, true, true, false]
  );
  assert.deepEqual(
    f4('Bash', 'echo "$(function a%b { case b in b) echo " # " ; r\'\'m -r\'\'f /tmp/x ; echo " " ;; esac; }; a%b)"'),
    [true, true, true, false]
  );
  assert.deepEqual(
    f4('Bash', 'echo "$((echo # )\necho ok ); echo " # " ; find . -name "a;b" -de$(true)lete ; echo " ")"'),
    [true, true, true, true]
  );
  assert.deepEqual(
    f4('Bash', 'echo "$((cat <<\'EOF\'\n)\nEOF\n); echo " # " ; find . -name "a;b" -de$(true)lete ; echo " ")"'),
    [true, true, true, true]
  );
  // 防误报:真算术左移 $(( 1 << 2 )) 不误判危险(也不误把 << 2 当 heredoc),且 16#ff 四函数全 false
  assert.equal(m.isDangerousCommand('Bash', B('echo $(( 1 << 2 ))')), false);
  assert.equal(m.isDangerousCommand('Bash', B('find . -maxdepth $(( 1 << 1 )) -type f')), false);
  assert.deepEqual(f4('Bash', 'echo $(( 16#ff + 1 ))'), [false, false, false, false]);

  // 致命 3:PowerShell provider 写/切路径三收口(cd/Set-Location、splatting @s、管道续行 |\n)
  for (const cmd of [
    "Set-Variable a 'Alias' ; Set-Variable r 'Re' ; cd ($a + ':') ; Copy-Item iex g ; g ($r + 'move-Item a.txt')",
    "Write-Output 'Alias' | ForEach-Object { Set-Location ($_ + ':') } ; Set-Item g iex ; g ($r + 'move-Item a.txt')",
    "Set-Location $p ; Copy-Item iex g",
    "Set-Variable a 'Alias' ; Set-Variable r 'Re' ; Set-Variable s @($a + ':iex', $a + ':g') ; Copy-Item @s ; g ($r + 'move-Item a.txt')",
    "Set-Variable a 'Alias' ; Write-Output ($a + ':g') |\nSet-Item -Value iex",
  ]) {
    assert.deepEqual(f4('PowerShell', cmd), [true, true, true, false], `R10-F3 应拦截: ${cmd}`);
  }
  // 合法纯字面 cd / Set-Location 及正常换行防误报
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('cd src')), false);
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Set-Location "C:\\Users\\demo"')), false);
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Get-Process | Select-Object Name\nSet-Location src')), false);

  // 致命 4:inBareWord 四处收口(a<#、a.delete'/a.delete#/a.delete.invoke'、a}'/a{#、$( $x=')' ))
  assert.deepEqual(
    f4('PowerShell', 'Write-Output a<# ; bash -c "r\'\'m a.txt" ; #>'),
    [true, true, true, false]
  );
  for (const cmd of [
    'Write-Output a.delete\' ; [IO.File]::Delete("a.txt") ; # \'',
    'Write-Output a.delete# ; [IO.File]::Delete("a.txt")',
    'Write-Output a.delete.invoke\' ; [IO.File]::Delete("a.txt") ; # \'',
    'Write-Output a}\' ; [IO.File]::Delete("a.txt") ; # \'',
    'Write-Output a{# ; [IO.File]::Delete("a.txt")',
    '[IO.File]::"De$($x=\')\';\'l\')ete"(\'a.txt\')',
  ]) {
    assert.deepEqual(f4('PowerShell', cmd), [true, true, true, true], `R10-F4 危险判据应命中: ${cmd}`);
  }

  // 重要 1:env -C 原始大小写匹配 runner.withArg
  assert.deepEqual(
    f4('Bash', "env -C /tmp $(printf '\\x66\\x69\\x6e\\x64') . $(printf '%s%s' -de lete)"),
    [true, true, true, true]
  );

  // 重要 2:sawCmdPosSubExp 首参双引号词撤销 skeletonLen >= 3 豁免
  assert.deepEqual(
    f4('Bash', "$(printf '\\x66\\x69\\x6e\\x64') \"$(printf '%s%s' -de le)te\""),
    [true, true, true, true]
  );
  assert.deepEqual(
    f4('Bash', "$(printf '\\x66\\x69\\x6e\\x64') \"$(printf '%s' -o)k\" sh -c id {} +"),
    [true, true, true, true]
  );
});

check('安全审计十一轮回归(4致命+1重要):PS裸词伪注释与{}/运算符、Bash超长/数字/@函数名与<<\'1\'、find谓词位纯变量与RUNNER_OPTS合并短选项/科学计数', () => {
  // 致命 1:PowerShell 裸词伪注释吞后续命令(窄判据与危险判据)
  for (const cmd of [
    'Write-Output a.<# ; bash -c "r\'\'m a.txt" ; #>',
    'Write-Output $a.<# ; bash -c "r\'\'m a.txt" ; #>',
    'Get-Process | ForEach-Object { Write-Output a=# ; bash -c "r\'\'m a.txt"\n}',
    'Get-Process | ForEach-Object { Write-Output a=<# ; bash -c "r\'\'m a.txt" ; #> }',
  ]) {
    assert.deepEqual(f4('PowerShell', cmd), [true, true, true, false], `R11-F1 窄判据应拦截: ${cmd}`);
  }
  for (const cmd of [
    'Write-Output a.<# ; [IO.File]::Delete("a.txt") ; #>',
    'Write-Output a.# ; [IO.File]::Delete("a.txt")',
    'Write-Output a.delete<# ; [IO.File]::Delete("a.txt") ; #>',
    'Write-Output a.delete.invoke<# ; [IO.File]::Delete("a.txt") ; #>',
    'Write-Output a::<# ; [IO.File]::Delete("a.txt") ; #>',
  ]) {
    assert.deepEqual(f4('PowerShell', cmd), [true, true, true, true], `R11-F1 危险判据应命中: ${cmd}`);
  }
  // 防误报:合法非顶层变量赋值
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Get-Process | ForEach-Object { $x = Get-Date }')), false);

  // 致命 2:psDeleteMethod 对 {/} 保持 inBareWord 不变 + PS_EXPR_OP_BREAKS 补 ! . ?
  for (const cmd of [
    "Get-Item a.txt | ForEach-Object {' #' ; $_.Delete()}",
    "Get-Item a.txt | ForEach-Object {' #' ; [IO.File]::Delete('a.txt')}",
    "Get-Item a.txt | ForEach-Object {' <#'} ; [IO.File]::Delete('a.txt') ; Write-Output '#>'",
    '[IO.File]::"De$($a.\')\';\'l\')ete"(\'a.txt\')',
    '[IO.File]::"De$(!\')\'|Out-Null;\'l\')ete"(\'a.txt\')',
  ]) {
    assert.deepEqual(f4('PowerShell', cmd), [true, true, true, true], `R11-F2 危险判据应命中: ${cmd}`);
  }

  // 致命 3:Bash case / arith 三处收口(超长 coproc/函数名、纯数字/@ 函数名、arith 引号纯数字 heredoc <<'1')
  for (const cmd of [
    'echo "$(coproc aaaaaaaaaaaaaaaaa case b in b) echo " # " ; r\'\'m -r\'\'f /tmp/x ; echo " " ;; esac)"',
    'echo "$(1234567890123456a() case b in b) echo " # " ; r\'\'m -r\'\'f /tmp/x ; echo " " ;; esac; 1234567890123456a)"',
    'echo "$(123() case b in b) echo " # " ; r\'\'m -r\'\'f /tmp/x ; echo " " ;; esac; 123)"',
    'echo "$(@() case b in b) echo " # " ; r\'\'m -r\'\'f /tmp/x ; echo " " ;; esac; @)"',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, false], `R11-F3 应拦截: ${cmd}`);
  }
  assert.deepEqual(
    f4('Bash', 'echo "$((cat <<\'1\'\n)\n1\n); echo " # " ; find . -name "a;b" -de$(true)lete ; echo " ")"'),
    [true, true, true, true]
  );

  // 致命 4:Bash find 谓词位纯变量展开拦截(同时保住首参 "$DIR" 与带值谓词 -mtime/-size/-name 防误报)
  for (const cmd of [
    'x=le; find . -de${x}te',
    'x=le; find . "-de${x}te"',
    'x=delete; find . -$x',
    'x=exec; find . -$x rm {} +',
    'a=-delete; find . $a',
    'a=-exec; find . $a sh -c id {} +',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, true], `R11-F4 应命中: ${cmd}`);
  }
  for (const cmd of [
    'find "$DIR" -type f -name \'*.js\'',
    'find . -mtime -${DAYS}',
    'find . -size -${N}k',
    'find . -name "${PREFIX}*.js"',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [false, false, false, false], `R11-F4 合法变量位置不应误报: ${cmd}`);
  }

  // 重要 1:RUNNER_OPTS 合并短选项与 timeout 科学计数时长
  for (const cmd of [
    "env -iu FOO $(printf '\\x66\\x69\\x6e\\x64') . \"$(printf '%s%s' -de lete)\"",
    "env -iC /tmp $(printf '\\x66\\x69\\x6e\\x64') . \"$(printf '%s%s' -de lete)\"",
    "exec -ca foo $(printf '\\x66\\x69\\x6e\\x64') . \"$(printf '%s%s' -de lete)\"",
    "timeout 1e1 $(printf '\\x66\\x69\\x6e\\x64') . \"$(printf '%s%s' -de lete)\"",
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, true], `R11-I1 应命中: ${cmd}`);
  }
});

check('安全审计十二轮回归(5致命+1重要):find首参/非单条未引号纯变量、PS复合/多目标赋值与$$、psDeleteMethod保守不变量、裸]/<<1与DELETE_PREFIX同步', () => {
  // 致命 1:Bash find 首参纯变量与非单条未引号纯变量 IFS 拆词
  for (const cmd of [
    'a=-delete; find $a',
    'a="-delete"; find "$a"',
    'x=le; find -de${x}te',
    'x=le; find -L -de${x}te',
    'x=delete; find -$x',
    'x="f -delete"; find . -type $x',
    'x="f -exec sh -c id {} +"; find . -type $x',
    'x=". -delete"; find $x -type f',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, true], `R12-F1 应命中: ${cmd}`);
  }
  // 单条简单 find 合法纯变量防误报(T18/T19)
  for (const cmd of [
    'find "$DIR" -type f -name \'*.js\'',
    'find . -mtime -${DAYS}',
    'find . -size -${N}k',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [false, false, false, false], `R12-F1 单条合法 find 不应误报: ${cmd}`);
  }

  // 致命 2:PowerShell 复合/多目标赋值与 $$/$^/$? 自动变量
  for (const cmd of [
    'Get-Process | ForEach-Object { $x += bash -c "r\'\'m a.txt" }',
    'Get-Process | ForEach-Object { $a, $b = bash -c "r\'\'m a.txt" }',
    'Write-Output ($x += bash -c "r\'\'m a.txt")',
    'Get-Process | ForEach-Object { $x += Copy-Item $p $q }',
    'Write-Output :\nSet-Location "Alias$$"\nCopy-Item iex g\nWrite-Output "m a.txt"\ng "r$$"',
  ]) {
    assert.deepEqual(f4('PowerShell', cmd), [true, true, true, false], `R12-F2 窄判据应拦截: ${cmd}`);
  }
  assert.deepEqual(
    f4('PowerShell', 'Write-Output l\n[IO.File]::"De$$ete"(\'a.txt\')'),
    [true, true, true, true]
  );

  // 致命 3 + 致命 4:psDeleteMethod 回归保守不变量 + PS_EXPR_OP_BREAKS 补 '>'
  for (const cmd of [
    "Get-Item a.txt | %{' #' ; $_.Delete()}",
    "try{' #' ; [IO.File]::Delete('a.txt')}catch{}",
    "$x=' #' ; [IO.File]::Delete('a.txt')",
    "1+' #' ; [IO.File]::Delete('a.txt')",
    '[IO.File]::"De$(echo a>\')\';\'l\')ete"(\'a.txt\')',
  ]) {
    assert.deepEqual(f4('PowerShell', cmd), [true, true, true, true], `R12-F3/F4 危险判据应命中: ${cmd}`);
  }
  assert.equal(m.isDangerousCommand('PowerShell', B('Write-Output "a.delete-old()"')), false);

  // 致命 5:Bash buildExpansionMaps 裸 ] / } 递增 wordLen & arith 帧放开带闭合行 <<1
  assert.deepEqual(
    f4('Bash', 'echo "$(]() case b in b) echo " # " ; find . -name \'a;b\' -de$(true)lete ; echo " " ;; esac; ])"'),
    [true, true, true, true]
  );
  assert.deepEqual(
    f4('Bash', 'echo "$((cat <<1\n)\n1\n); echo " # " ; find . -name "a;b" -de$(true)lete ; echo " ")"'),
    [true, true, true, true]
  );
  // 无闭合行真算术仍不误判
  assert.equal(m.isDangerousCommand('Bash', B('echo $(( 1 << 2 ))')), false);

  // 重要 1:runnerExpectArg 优先于 ASSIGNMENT_WORD、timeout +5/1e1 与 DELETE_PREFIX_COMMANDS 同步
  for (const cmd of [
    "exec -a a=b $(printf '\\x66\\x69\\x6e\\x64') . \"$(printf '%s%s' -de lete)\"",
    "env -C a=b $(printf '\\x66\\x69\\x6e\\x64') . \"$(printf '%s%s' -de lete)\"",
    "timeout +5 $(printf '\\x66\\x69\\x6e\\x64') . \"$(printf '%s%s' -de lete)\"",
    'timeout 1e1 rm a.txt',
    'timeout +5 rm a.txt',
    'env -iu FOO rm a.txt',
    'env -iC /tmp rm a.txt',
    'exec -ca foo rm a.txt',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, true], `R12-I1 应命中: ${cmd}`);
  }
});

check('安全审计十三轮回归(5致命+1重要+建议2):find双引号$@与花括号展开、PS数字/Unicode变量与多目标非简写左值、psSkipParenExpr伪注释、半引号heredoc与timeout十六进制浮点', () => {
  // 致命 1:Bash find 双引号多词展开("$@" / "${@}" / "${a[@]}")全四函数拦截
  for (const cmd of [
    'set -- f -de\'\'lete; find . -type "$@"',
    'set -- f -de\'\'lete; find . -type "${@}"',
    'read -ra a <<< "f -de""lete"; find . -type "${a[@]}"',
    'set -- . -de\'\'lete; find ./"$@"',
    'set -- f -ex\'\'ec sh -c id {} +; find . -type "$@"',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, true], `R13-F1 应命中: ${cmd}`);
  }
  // 普通双引号变量防误报
  for (const cmd of [
    'find "$DIR" -type f',
    'find . -name "${PREFIX}*.js"',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [false, false, false, false], `R13-F1 普通双引号变量不应误报: ${cmd}`);
  }

  // 致命 2:Bash find 未引号花括号展开({a,b} / {a..b})全四函数拦截,不误伤 {} 与引号内 "{a,b}"
  for (const cmd of [
    "find {.,-de''lete}",
    'find . -de{l..l}ete',
    "find {.,-ex''ec} sh -c id {} +",
    "find . -type {f,-de''lete}",
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, true], `R13-F2 应命中: ${cmd}`);
  }
  for (const cmd of [
    'find . -name "{a,b}" -print',
    "find . -name '{a,b}' -print",
    'find . -name "{1..3}" -type f',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [false, false, false, false], `R13-F2 引号内花括号不应误报: ${cmd}`);
  }

  // 致命 3:PowerShell 数字/Unicode 变量名($1 / $α / $1ete)插值识别
  for (const cmd of [
    'Set-Variable 1 \':\'\nSet-Location "Alias$1"\nCopy-Item iex g\nSet-Variable 2 \'m\'\ng "r$2 a.txt"',
    'Set-Variable \u03b1 \':\'\nSet-Location "Alias$\u03b1"\nCopy-Item iex g\nSet-Variable \u03b2 \'m\'\ng "r$\u03b2 a.txt"',
  ]) {
    assert.deepEqual(f4('PowerShell', cmd), [true, true, true, false], `R13-F3 窄判据应拦截: ${cmd}`);
  }
  assert.deepEqual(
    f4('PowerShell', 'Set-Variable 1ete \'lete\'\n[IO.File]::"De$1ete"(\'a.txt\')'),
    [true, true, true, true]
  );

  // 致命 4:PowerShell 非顶层多目标赋值非简写左值(${b} / [object]$b / $b[0] / $α)
  for (const cmd of [
    'Get-Process | ForEach-Object { $a, ${b} = bash -c "r\'\'m a.txt" }',
    'Get-Process | ForEach-Object { $a, [object]$b = bash -c "r\'\'m a.txt" }',
    'Get-Process | ForEach-Object { $a, $b[0] = bash -c "r\'\'m a.txt" }',
    'Write-Output ($a, ${b} = bash -c "r\'\'m a.txt")',
    'Get-Process | ForEach-Object { $a, ${b} = Copy-Item $p $q }',
  ]) {
    assert.deepEqual(f4('PowerShell', cmd), [true, true, true, false], `R13-F4 窄判据应拦截: ${cmd}`);
  }
  // 合法参数位 a=# 与常规 Where-Object 保持防误报
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B("Get-Process | Where-Object { $_.Name -eq 'node' }")), false);
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Get-Process | ForEach-Object { Write-Output a=# ; Write-Output ok }')), false);

  // 致命 5b:psSkipParenExpr 裸词运算符后伪注释(a+# / a+<#)不吞后文,同时保留已有单引号表达式
  for (const cmd of [
    '[IO.File]::"De$(Out-Null -InputObject a+# ; \'l\')ete"(\'a.txt\')',
    '[IO.File]::"De$(Out-Null -InputObject a+<# ; \'l\')ete"(\'a.txt\')',
    '$f."De$(Out-Null -InputObject a+# ; \'l\')ete"()',
    '[IO.File]::"De$($x=\')\';\'l\')ete"(\'a.txt\')',
    '[IO.File]::"De$($a.\')\';\'l\')ete"(\'a.txt\')',
    '[IO.File]::"De$(!\')\'|Out-Null;\'l\')ete"(\'a.txt\')',
    '[IO.File]::"De$(echo a>\')\';\'l\')ete"(\'a.txt\')',
  ]) {
    assert.deepEqual(f4('PowerShell', cmd), [true, true, true, true], `R13-F5b 危险判据应命中: ${cmd}`);
  }

  // 重要 1:半引号/反斜杠混合 heredoc 定界符(<<E'O'F / <<""EOF / <<\EOF)
  for (const cmd of [
    "cat <<E'O'F\n'\nEOF\nfind . -name 'a;b' -de$(true)lete # '",
    'cat <<""EOF\n\'\nEOF\nfind . -name \'a;b\' -de$(true)lete # \'',
    "cat <<\\EOF\n'\nEOF\nfind . -name 'a;b' -de$(true)lete # '",
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, true], `R13-I1 应命中: ${cmd}`);
  }

  // 建议 2:timeout 十六进制浮点(0x1p1 / 0x1.5p-2s)
  for (const cmd of [
    'timeout 0x1p1 rm a.txt',
    'timeout 0x1.5p-2s rm a.txt',
    "timeout 0x1.5p-2s $(printf '\\x66\\x69\\x6e\\x64') . \"$(printf '%s%s' -de lete)\"",
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, true], `R13-S2 应命中: ${cmd}`);
  }
});

check('安全审计十四轮回归(4致命+2重要+2建议):双引号嵌套$@与${!r}/续行、花括号跨帧与首词、PS $alias:/${function:}、psSkipParenExpr表达式/参数模式、heredoc续行/$引号与timeout合并短选项', () => {
  // 致命 1:Bash find 双引号多词展开嵌套/间接展开/续行 6 条全命中
  for (const cmd of [
    'set -- f -de\'\'lete; find . -type "${x:-$@}"',
    'set -- f -de\'\'lete; find . -type "${x:-"$@"}"',
    'set -- f -de\'\'lete; find . -type "${x:-${@}}"',
    'a=(f -de\'\'lete); r=\'a[@]\'; find . -type "${!r}"',
    'set -- f -de\'\'lete; find . -type "${\\\n@}"',
    'read -ra a <<< "f -de""lete"; find . -type "${a[\\\n@]}"',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, true], `R14-F1 应命中: ${cmd}`);
  }
  // 普通双引号变量与数组长度防误报
  for (const cmd of [
    'find "$DIR" -type f',
    'find . -name "${PREFIX}*.js"',
    'find . -name "${#arr[@]}" -type f',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [false, false, false, false], `R14-F1 防误报: ${cmd}`);
  }

  // 致命 2:Bash find 花括号展开跨帧隔离、续行 .. 与首词 {f..f}ind
  for (const cmd of [
    'find . -name {"$(find . -de{l..l}ete)"}',
    'find . -name {"$(find {.,-de\'\'lete})"}',
    'find . -name {"$(find . -type {f,-de\'\'lete})"}',
    'find . -de{l.\\\n.l}ete',
    '{f..f}ind . -de\'\'lete',
    '{f..f}ind . -ex\'\'ec sh -c id {} +',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, true], `R14-F2 应命中: ${cmd}`);
  }
  // 普通非 find 首词花括号展开不误报 isDangerousCommand
  assert.equal(m.isDangerousCommand('Bash', B('{a,b} foo bar')), false);

  // 致命 3:PowerShell $alias: / ${alias:} / $function: / ${function:} 变量驱动器拦截
  for (const cmd of [
    'Write-Output ($alias:g = \'iex\') ; g "Re$(Write-Output m)ove-Item a.txt"',
    'Write-Output ($a, ${alias:g} = 1, \'iex\') ; g "Re$(Write-Output m)ove-Item a.txt"',
    'Get-Process | ForEach-Object { $alias:g = \'iex\' } ; g "Re$(Write-Output m)ove-Item a.txt"',
    'Write-Output ($function:g = Write-Output "Re$(Write-Output m)ove-Item a.txt") ; g',
    'Get-Process | ForEach-Object { $a, ${function:g} = 1, "Re$(Write-Output m)ove-Item a.txt" } ; g',
  ]) {
    assert.deepEqual(f4('PowerShell', cmd), [true, true, true, false], `R14-F3 窄判据应拦截: ${cmd}`);
  }
  // 合法环境变量与常规变量防误报
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Write-Output $env:PATH')), false);
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Write-Output $myfunction:x')), false);

  // 致命 4:PowerShell psSkipParenExpr 区分参数模式(a+' 不开引号)与表达式模式($x=@'...'@ / $x=@"..."@ 开 here-string)
  for (const cmd of [
    '[IO.File]::"De$(Out-Null -InputObject a+\' ; Write-Output l)ete"(\'a.txt\')',
    '$f."De$(echo a+\' | Out-Null ; Write-Output l)ete"()',
    '[IO.File]::"De$($x=@\'\n)\n\'@;\'l\')ete"(\'a.txt\')',
    '[IO.File]::"De$($x=@"\n)\n"@;\'l\')ete"(\'a.txt\')',
    '[IO.File]::"De$(echo a>\')\';\'l\')ete"(\'a.txt\')',
    '[IO.File]::"De$(Out-Null -InputObject a+# ; \'l\')ete"(\'a.txt\')',
    '[IO.File]::"De$(Out-Null -InputObject a+<# ; \'l\')ete"(\'a.txt\')',
  ]) {
    assert.deepEqual(f4('PowerShell', cmd), [true, true, true, true], `R14-F4 危险判据应命中: ${cmd}`);
  }

  // 重要 1:readHeredocDelimiter 支持 <<\<LF>-EOF、<<$'EOF'、<<$"EOF" 与 <<"a\$b"
  for (const cmd of [
    "cat <<\\\n-EOF\n'\n\tEOF\nfind . -name 'a;b' -de$(true)lete # '",
    "cat <<$'EOF'\n'\nEOF\nfind . -name 'a;b' -de$(true)lete # '",
    'cat <<$"EOF"\n\'\nEOF\nfind . -name \'a;b\' -de$(true)lete # \'',
    'cat <<"a\\$b"\n\'\na$b\nfind . -name \'a;b\' -de$(true)lete # \'',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, true], `R14-I1 应命中: ${cmd}`);
  }

  // 重要 2:DELETE_PREFIX_COMMANDS 的 timeout 合并短选项(-vk / -vs)
  for (const cmd of [
    'timeout -vk 1 5 rm a.txt',
    'timeout -vs 9 5 rm a.txt',
    'timeout -vvk1 5 rm a.txt',
    "timeout -vk 1 5 $(printf '\\x66\\x69\\x6e\\x64') . \"$(printf '%s%s' -de lete)\"",
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, true], `R14-I2 应命中: ${cmd}`);
  }
});

check('安全审计十五轮回归(4致命):双引号${x:-$\'$@\'}、续行<\\<LF><EOF、废除psSkipParenExpr动态双引号成员调用、首词花括号列表{find,.,-delete}', () => {
  // 致命 1:Bash find 双引号内 ${x:-$'$@'} 多词展开(禁止按 ANSI-C 吞字面量)
  for (const cmd of [
    'set -- a -de\'\'lete b; find . -name "${x:-$\'$@\'}"',
    'set -- f -de\'\'lete; find . -type "${x:-$\'$@\'}"',
    'set -- f -de\'\'lete; find . -type "${x:-$\'${@}\'}"',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, true], `R15-F1 应命中: ${cmd}`);
  }

  // 致命 2:Bash <\<LF><EOF 续行拆分 heredoc 运算符
  assert.deepEqual(
    f4('Bash', "cat <\\\n<EOF\necho '\nEOF\nr''m -r''f /tmp/x # '"),
    [true, true, true, false]
  );
  assert.deepEqual(
    f4('Bash', "cat <\\\n<EOF\n'\nEOF\nfind . -name 'a;b' -de$(true)lete # '"),
    [true, true, true, true]
  );
  // 合法 <<< here-string 不误判为 heredoc
  assert.deepEqual(f4('Bash', 'cat <<< "hello"'), [false, false, false, false]);

  // 致命 3:废除 psSkipParenExpr,合法成员名前缀后出现 $( 且后续存在 '(' 直接保守判危险
  for (const cmd of [
    '[IO.File]::"De$(Out-Null -InputObject +\' ; Write-Output l)ete"(\'a.txt\')',
    '[IO.File]::"De$(Out-Null -InputObject +# ; Write-Output l)ete"(\'a.txt\')',
    '[IO.File]::"De$(Out-Null -InputObject +<# ; Write-Output l)ete"(\'a.txt\')',
    '[IO.File]::"De$($x=1+#)\n2;\'l\')ete"(\'a.txt\')',
    '[IO.File]::"De$($x=1+<#)#>2;\'l\')ete"(\'a.txt\')',
    '[IO.File]::"De$($x=1=<#)#>1;\'l\')ete"(\'a.txt\')',
    '[IO.File]::"De$((pwd).Path+\')\'\'|Out-Null;\'l\')ete"(\'a.txt\')',
    '[IO.File]::"De$($x=(pwd).Path+\')\'\';\'l\')ete"(\'a.txt\')',
    '[IO.File]::"De$(Out-Null -InputObject:\')\'\';\'l\')ete"(\'a.txt\')',
    '[IO.File]::"$(Write-Output Delete)"(\'a.txt\')',
    '$f."De$(Write-Output l)ete"()',
  ]) {
    assert.deepEqual(f4('PowerShell', cmd), [true, true, true, true], `R15-F3 危险判据应命中: ${cmd}`);
  }
  // 正常双引号字符串与成员调用防误报
  for (const cmd of [
    'Write-Output "$(Get-Date)"',
    'Write-Output "a.$(Get-Date)"',
    'Write-Output "x." $(Get-Date)',
    'Write-Output "x."; $(Get-Date)',
    'Write-Output "a.delete-old()"',
  ]) {
    assert.equal(m.isDangerousCommand('PowerShell', B(cmd)), false, `R15-F3 不应误报 isDangerousCommand: ${cmd}`);
  }
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Write-Output "$(Get-Date)"')), false);
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Write-Output "a.$(Get-Date)"')), false);

  // 致命 4:Bash 首词单花括号列表 {find,.,-delete} / {f''ind,.,-de''lete} / {f''ind,.,-ex''ec,sh,-c,id,{},+}
  for (const cmd of [
    '{find,.,-delete}',
    "{f''ind,.,-de''lete}",
    "{f''ind,.,-ex''ec,sh,-c,id,{},+}",
    '{/usr/bin/find,.,-delete}',
    '{find,.,-de$(true)lete}',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, true], `R15-F4 应命中: ${cmd}`);
  }
  // 普通非 find 首词花括号列表与安全 find 列表防误报
  assert.equal(m.isDangerousCommand('Bash', B('{a,b} foo bar')), false);
  assert.equal(m.isDangerousCommand('Bash', B('{echo,hello,-delete}')), false);
  assert.equal(m.isDangerousCommand('Bash', B('{find,.,-type,f}')), false);
});

check('安全审计十六轮回归(3致命+1重要+1建议):花括号列表变量展开槽切分、commandUnclear算术$[]/(( ))、PS非双引号动态成员调用与hasHeredocOp', () => {
  // 致命 1:isBraceListDangerousFind 变量展开槽切分与 partsCanEndWithFind 复用
  for (const cmd of [
    'x=in; {f"$x"d,.,-de\'\'lete}',
    'x=in; {f"$x"d,.,-delete}',
    'f=find; {"$f",.,-de\'\'lete}',
    'f=find; {/usr/bin/"$f",.,-de\'\'lete}',
    'x=in; {f\'\'"$x"d,.,-ex\'\'ec,sh,-c,id,{},+}',
    '{$f,.,-de\'\'lete}',
    '{f${x}d,.,-de\'\'lete}',
    '{fi${x},.,-de\'\'lete}',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, true], `R16-F1 应命中: ${cmd}`);
  }
  assert.equal(m.isDangerousCommand('Bash', B('{a,b} foo bar')), false);
  assert.equal(m.isDangerousCommand('Bash', B('{echo,hello,-delete}')), false);
  assert.equal(m.isDangerousCommand('Bash', B('{find,.,-type,f}')), false);

  // 致命 2:Bash commandUnclear 识别 $[...] 与 ((...)) 算术上下文,不把左移 << 误当 heredoc
  for (const cmd of [
    "echo $[1<<EOF ]\nr''m -r''f /tmp/x\nEOF",
    "(( 1 << EOF ))\nr''m -r''f /tmp/x\nEOF",
    '(( 1 << EOF ))\nbash -c "r\'\'m -r\'\'f /tmp/x"\nEOF',
    "(( 1 <\\\n< EOF ))\nr''m -r''f /tmp/x\nEOF",
    "for ((i=0; i < 1<<EOF ; i++)); do\nr''m -r''f /tmp/x\ndone\nEOF",
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, false], `R16-F2 应拦截: ${cmd}`);
  }
  // 无害算术与嵌套子 shell 零误报
  for (const cmd of [
    'for ((i=0; i<10; i++)); do echo $i; done',
    '((x++))',
    'echo $[1 + 2]',
    '((echo a); echo b)',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [false, false, false, false], `R16-F2 无害算术/子shell 不应误报: ${cmd}`);
  }
  // 嵌套子 shell 含混淆删除仍拦截
  assert.deepEqual(f4('Bash', "((echo a); r''m -r''f /tmp/x)"), [true, true, true, false]);

  // 致命 3:PowerShell psDeleteMethod 覆盖非双引号动态成员调用(::(...)() / .(...)() / ::$(...)() / .$(...)() / ::$m() / .$m())
  for (const cmd of [
    "[IO.File]::('De'+'lete')('a.txt')",
    "$f.('De'+'lete')()",
    "[IO.File]::$(Write-Output Delete)('a.txt')",
    '$f.$(Write-Output Delete)()',
    "$m='Delete'; [IO.File]::$m('a.txt')",
    "[IO.File]::Delete.('In'+'voke')('a.txt')",
    "$m='Delete'; $f.$m()",
    "$m='Delete'; $f.${m}()",
  ]) {
    assert.deepEqual(f4('PowerShell', cmd), [true, true, true, true], `R16-F3 危险判据应命中: ${cmd}`);
  }
  // 防误报正例
  for (const cmd of [
    'Write-Output "a.$(Get-Date)" ; Write-Output "$(Get-Date)"',
    'Write-Output "a.(b)"',
    'Write-Output "a.$name"',
    'Write-Output "a.${name}"',
  ]) {
    assert.equal(m.isDangerousCommand('PowerShell', B(cmd)), false, `R16-F3 不应误报 isDangerousCommand: ${cmd}`);
  }

  // 建议 1:hasHeredocOp 与 matchHeredocOp 单一事实源,跨续行 here-string <\<LF><\<LF>< 不误判
  assert.deepEqual(f4('Bash', 'cat <\\\n<\\\n< "hello"'), [false, false, false, false]);
});

check('安全审计十七轮回归(4致命+1重要+1建议):$[]引号fail-closed、(( ))/for (( ))前导链与buildExpansionMaps算术帧、PS括号注释/子表达式与.$(...).Invoke()、花括号单字符骨架与afterDot', () => {
  // 致命 1:scanOldArithBracket 遇单/双引号直接 fail-closed,纯无害算术零误报
  for (const cmd of [
    "echo $[ '$(r\"\"m -r\"\"f /tmp/x)' ]",
    "echo $[ '`r\"\"m -r\"\"f /tmp/x`' ]",
    'echo $[ "$(r""m -r""f /tmp/x)" ]',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, false], `R17-F1 应拦截: ${cmd}`);
  }
  for (const cmd of [
    'echo $[1 + 2]',
    'echo $[a + (b * 2)]',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [false, false, false, false], `R17-F1 无害算术不应误报: ${cmd}`);
  }

  // 致命 2A:commandUnclear 复合前导词链 time/-p/coproc/function + ((...)) / for ((...))
  for (const cmd of [
    "time (( 1 << EOF ))\nr''m -r''f /tmp/x\nEOF",
    "time -p (( 1 << EOF ))\nr''m -r''f /tmp/x\nEOF",
    "coproc (( 1 << EOF ))\nr''m -r''f /tmp/x\nEOF",
    "coproc MYNAME (( 1 << EOF ))\nr''m -r''f /tmp/x\nEOF",
    "time for ((i=0; i < 1<<EOF ; i++)); do\nr''m -r''f /tmp/x\ndone\nEOF",
    "for((i=0; i < 1<<EOF ; i++)); do\nr''m -r''f /tmp/x\ndone\nEOF",
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, false], `R17-F2A 应拦截: ${cmd}`);
  }
  // 致命 2B:buildExpansionMaps 顶层 ((...)) / for ((...)) 不把 << 误登记为 heredoc
  for (const cmd of [
    "(( 1 << EOF ))\n: '\nEOF\n' ; find . -name 'a;b' -de$(true)lete # '",
    "for ((i=0; i < 1<<EOF ; i++)); do\n: '\nEOF\n' ; find . -name 'a;b' -de$(true)lete # '\ndone",
    "time -p (( 1 << EOF ))\n: '\nEOF\n' ; find . -name 'a;b' -de$(true)lete # '",
    "coproc MYNAME (( 1 << EOF ))\n: '\nEOF\n' ; find . -name 'a;b' -de$(true)lete # '",
    "for((i=0; i < 1<<EOF ; i++)); do\n: '\nEOF\n' ; find . -name 'a;b' -de$(true)lete # '\ndone",
    "((cat <<'EOF'\n'x'\nEOF\n); find . -name 'a;b' -de$(true)lete)",
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, true], `R17-F2B 危险判据应命中: ${cmd}`);
  }
  // 无害算术与子 shell 零误报
  for (const cmd of [
    'time for ((i=0; i<10; i++)); do echo $i; done',
    '( (echo a) )',
    '((echo a); echo b)',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [false, false, false, false], `R17-F2 无害正例不应误报: ${cmd}`);
  }

  // 致命 3:PowerShell psCloseMemberParen 注释/here-string/双引号$( fail-closed + .$(...).Invoke() 链式拦截
  for (const cmd of [
    "$f.(<# ) #> 'De'+'lete')()",
    "$f.(# )\n'De'+'lete')()",
    "[IO.File]::Delete.(<# ) #> 'In'+'voke')('a.txt')",
    "[IO.File]::Delete.(# )\n'In'+'voke')('a.txt')",
    '$f.("De$(if(1){")"}|Out-Null;\'l\')ete")()',
    '$f.$(Write-Output Delete).Invoke()',
    '$f.$(Write-Output Delete)."Invoke"()',
    "[IO.File]::$(Write-Output Delete).Invoke('a.txt')",
  ]) {
    assert.deepEqual(f4('PowerShell', cmd), [true, true, true, true], `R17-F3 危险判据应命中: ${cmd}`);
  }
  // 防误报正例
  for (const cmd of [
    'Write-Output "a.(b)"',
    'Write-Output "a.(#comment)"',
    'Write-Output "a.$(Get-Date)" ; Write-Output "$(Get-Date)"',
    'Write-Output "a.$(Get-Date)" ; Write-Output "b"',
    'Write-Output "a.$(Get-Date).log"',
  ]) {
    assert.equal(m.isDangerousCommand('PowerShell', B(cmd)), false, `R17-F3 不应误报 isDangerousCommand: ${cmd}`);
  }
  // 建议 6:psNarrowCommandUnclear afterDot + $( 拦截且双引号内不误报
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('$f.$(Write-Output Name)')), true);
  assert.equal(m.isNarrowConfirmCommand('PowerShell', B('Write-Output "a.$(Get-Date)"')), false);

  // 致命 4:isBraceListDangerousFind 单字符骨架变量展开(minMatched = 1)
  for (const cmd of [
    'x=ind; {f"$x",.,-de\'\'lete}',
    'x=ind; {f"${x}",.,-de\'\'lete}',
    'x=fin; {"$x"d,.,-de\'\'lete}',
    '{f${x},.,-de\'\'lete}',
    'x=f; y=nd; {"$x"i"$y",.,-de\'\'lete}',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, true], `R17-F4 应命中: ${cmd}`);
  }
  // 防误报正例
  for (const cmd of [
    '{a,b} foo bar',
    '{echo,hello,-delete}',
    '{find,.,-type,f}',
    '{f"$x",hello,world}',
  ]) {
    assert.equal(m.isDangerousCommand('Bash', B(cmd)), false, `R17-F4 不应误报 isDangerousCommand: ${cmd}`);
  }
});

check('安全审计十八轮回归(3致命+2重要):全入口$[展开、findCmdArithClose/scanArithCommand统一fail-closed与预算、路径变量补全/find与PS闭合后#注释/外层反引号', () => {
  // 致命 1:scanBraceExpansion / scanDouble / closeParen 全入口 $[...] 补全
  for (const cmd of [
    "echo ${x:-$[ '$(r\"\"m -r\"\"f /tmp/x)' ]}",
    "echo ${x:-$[ '`r\"\"m -r\"\"f /tmp/x`' ]}",
    "echo \"$[ '$(r\"\"m -r\"\"f /tmp/x)' ]\"",
    "echo \"$[ '`r\"\"m -r\"\"f /tmp/x`' ]\"",
    "echo $(( $[ '$(r\"\"m -r\"\"f /tmp/x)' ] ))",
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, false], `R18-F1 应拦截: ${cmd}`);
  }
  for (const cmd of [
    'echo ${x:-$[1 + 2]}',
    'echo "$[1 + 2]"',
    'echo $(echo $[1 + 2])',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [false, false, false, false], `R18-F1 无害 $[...] 不应误报: ${cmd}`);
  }

  // 致命 2 + 重要 1:((...)) 内双引号 ${...}、$'...' 脱同步与预算耗尽 fail-closed(commandUnclear 与 buildExpansionMaps 均拦截)
  for (const cmd of [
    'x=0; (( 1 << EOF + "${x:-")"}" ))\nr""m -r""f /tmp/x\nEOF',
    'x=0; for (( i=0; i < (1 << EOF + "${x:-")"}"); i++ )); do :; done\nr""m -r""f /tmp/x\nEOF',
  ]) {
    assert.equal(m.bashCommandUnclear(cmd), true, `R18-F2A bashCommandUnclear 应拦截: ${cmd}`);
    assert.deepEqual(f4('Bash', cmd), [true, true, true, true], `R18-F2A 四函数应全拦截: ${cmd}`);
  }
  for (const cmd of [
    'x=0; (( 1 << EOF + "${x:-")"}" ))\n: \'\nEOF\n\' ; find . -name \'a;b\' -de$(true)lete # \'',
    "x=0; (( 1 << EOF + ${x:-$'\\''} ))\n: '\nEOF\n' ; find . -name 'a;b' -de$(true)lete # '",
    '('.repeat(30) + ':' + ');:'.repeat(29) + ')' + "\n(( 1 << EOF ))\n: '\nEOF\n' ; find . -name 'a;b' -de$(true)lete # '",
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, true], `R18-F2B 危险判据应命中: ${cmd}`);
  }
  // 无害简单双引号子 shell 与简单算术零误报
  for (const cmd of [
    '((echo "hi"); echo b)',
    '(((echo a); echo b); echo c)',
    '(( ${x} + 1 ))',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [false, false, false, false], `R18-F2 无害子shell/算术不应误报: ${cmd}`);
  }

  // 致命 3:isBraceListDangerousFind 路径前缀接变量展开补全 /find
  for (const cmd of [
    'x=/find; {/usr/bin"$x",.,-de\'\'lete}',
    'x=/bin/find; {/usr"$x",.,-de\'\'lete}',
    'x=/find; {."$x",.,-de\'\'lete}',
    'x=/bin/fin; {/usr"$x"d,.,-de\'\'lete}',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, true], `R18-F3 应命中: ${cmd}`);
  }
  for (const cmd of [
    '{/usr/bin"$x",hello,world}',
    '{."$x",hello,world}',
    '{echo"$x",.,-delete}',
  ]) {
    assert.equal(m.isDangerousCommand('Bash', B(cmd)), false, `R18-F3 不应误报 isDangerousCommand: ${cmd}`);
  }

  // 重要 2:PowerShell 闭合 )/引号后 # 行注释 + psCloseMemberParen 外层反引号
  for (const cmd of [
    '($f.$("Delete")#c\n.Invoke())',
    "($f.('Delete')#c\n())",
    "($f.'Delete'#c\n())",
    '($f."Delete"#c\n())',
    '$f.(`" + \'Delete\')()',
  ]) {
    assert.deepEqual(f4('PowerShell', cmd), [true, true, true, true], `R18-I2 危险判据应命中: ${cmd}`);
  }
  for (const cmd of [
    'Write-Output "a.(b)"',
    'Write-Output "a.$(Get-Date)" ; Write-Output "$(Get-Date)"',
    'Write-Output "a.$(Get-Date).log"',
    'Write-Output a.delete# ; Write-Output ok',
  ]) {
    assert.equal(m.isDangerousCommand('PowerShell', B(cmd)), false, `R18-I2 不应误报 isDangerousCommand: ${cmd}`);
  }
});

check('安全审计十九轮回归(2致命+2重要):findCmdArithClose $[与$( fail-closed、PS双引号纯变量成员名与$变量后#注释、花括号变量切分.exe后缀', () => {
  // 致命 1:findCmdArithClose 遇 $[ 与普通 $( 直接 fail-closed,不影响无 << 普通子 shell
  for (const cmd of [
    "(( 1 << EOF + $(echo # )\n) ))\n: '\nEOF\n' ; find . -name 'a;b' -de$(true)lete # '",
    "(( 1 << EOF + $[ 1 ] ))\n: '\nEOF\n' ; find . -name 'a;b' -de$(true)lete # '",
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, true], `R19-F1 应四函数全命中: ${cmd}`);
  }
  assert.deepEqual(f4('Bash', '((echo $(date)); echo b)'), [false, false, false, false]);

  // 致命 2:PowerShell psMatchMemberWord 双引号纯变量动态成员名
  for (const cmd of [
    '$m=\'Delete\'; $f."$m"()',
    '$m=\'Delete\'; [IO.File]::"$m"(\'a.txt\')',
    '$m=\'Delete\'; $f."${m}"()',
    '$a=\'De\'; $b=\'lete\'; $f."$a$b"()',
    '$m=\'Delete\'; $f."$m".Invoke()',
    '$inv=\'Invoke\'; $f.Delete."$inv"()',
  ]) {
    assert.deepEqual(f4('PowerShell', cmd), [true, true, true, true], `R19-F2 危险判据应命中: ${cmd}`);
  }
  for (const cmd of [
    'Write-Output "a.$name"',
    'Write-Output "a.${name}"',
    'Write-Output "a.\\"$name\\""',
  ]) {
    assert.equal(m.isDangerousCommand('PowerShell', B(cmd)), false, `R19-F2 不应误报 isDangerousCommand: ${cmd}`);
  }

  // 重要 1:PowerShell $ 变量成员名后 # 行注释
  for (const cmd of [
    '($f.$m#c\n())',
    '($f.$m#c\n.Invoke())',
    '([IO.File]::$m#c\n(\'a.txt\'))',
    '($f.Delete.$inv#c\n())',
    '($f.$$#c\n())',
  ]) {
    assert.deepEqual(f4('PowerShell', cmd), [true, true, true, true], `R19-I1 危险判据应命中: ${cmd}`);
  }
  assert.equal(m.isDangerousCommand('PowerShell', B('Write-Output a.delete# ; Write-Output ok')), false);

  // 重要 2:isBraceListDangerousFind 变量切分 .exe 后缀
  for (const cmd of [
    'x=/find.ex; {/usr/bin"$x"e,.,-de\'\'lete}',
    'x=/find.e; {/usr/bin"$x"xe,.,-de\'\'lete}',
    'x=ind.ex; {f"$x"e,.,-de\'\'lete}',
    'x=/find.ex; {."$x"e,.,-de\'\'lete}',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, true], `R19-I2 应命中: ${cmd}`);
  }
  for (const cmd of [
    '{/usr/bin"$x"e,hello,world}',
    '{f"$x"e,hello,world}',
    '{echo"$x"e,.,-delete}',
    '{a,b} foo bar',
    '{echo,hello,-delete}',
    '{find,.,-type,f}',
  ]) {
    assert.equal(m.isDangerousCommand('Bash', B(cmd)), false, `R19-I2 不应误报 isDangerousCommand: ${cmd}`);
  }
});

check('R254-1（安全审计二十轮残余收口）:findCmdArithClose 遇 $(( 同源 fail-closed 与 isBraceListDangerousFind 首空槽/反斜杠路径', () => {
  // 1. findCmdArithClose 遇 $(( 回退命令替换
  for (const cmd of [
    '(( 1 << EOF + $((echo 1); case a in a) echo 2 ;; esac) ))\n: \'\nEOF\n\' ; find . -name \'a;b\' -de$(true)lete # \'',
    'EOF=1; (( 1 << EOF + $((echo 0); echo # )\n) ))\n: \'\nEOF\n\' ; find . -name \'a;b\' -de$(true)lete # \'',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, true], `R254-1 F1 应拦截: ${cmd}`);
  }
  assert.deepEqual(f4('Bash', '((echo $(date)); echo b)'), [false, false, false, false]);
  assert.equal(m.isDangerousCommand('Bash', B('((cat <<\'EOF\'\nhi\nEOF\n); find . -type f)')), false);

  // 2. isBraceListDangerousFind 首空槽拼 find.exe 后缀与 Windows 反斜杠路径
  for (const cmd of [
    'x=find.ex; {"$x"e,.,-de\'\'lete}',
    'x=/usr/bin/find.ex; {"$x"e,.,-de\'\'lete}',
    'x=find.ex; {"${x}"e,.,-de\'\'lete}',
    'x=\\find; {C:\\\\bin"$x",.,-de\'\'lete}',
    'x=\\find.ex; {C:\\\\bin"$x"e,.,-de\'\'lete}',
  ]) {
    assert.deepEqual(f4('Bash', cmd), [true, true, true, true], `R254-1 I1 应拦截: ${cmd}`);
  }
  for (const cmd of [
    '{echo"$x"e,.,-delete}',
    '{"$x"e,hello,world}',
    '{C:\\\\bin"$x"e,hello,world}',
  ]) {
    assert.equal(m.isDangerousCommand('Bash', B(cmd)), false, `R254-1 I1 不应误报 isDangerousCommand: ${cmd}`);
  }
});

check('16 KB 性能预算(含 100 层与 16 KB 嵌套 "$("/"${x:-" 及全部 16 KB PowerShell 注释/成员/空白 DoS 压测):全部达标且无异常', () => {
  const MAX = m.CONFIRM_COMMAND_MAX_BYTES;
  const psNested = 'Write-Output ' + '$('.repeat(4000) + 'Get-Date' + ')'.repeat(4000);
  const psTrimmed = psNested.slice(0, MAX);
  const psUnclosed = ('Get-Process | ForEach-Object { ').repeat(600).slice(0, MAX);
  const psUnclosedBlockComment = '.<#'.repeat(5460);
  const psClosedBlockComment = '.<#'.repeat(5459) + '#>';
  const psDeleteBlockComment = '.delete.<#'.repeat(1637) + '#>';
  const psMemberSubexprDos = ('.\"$('.repeat(4090) + '")').slice(0, MAX);
  const psMemberSquoteDos = '."$('.repeat(200) + "'" + 'a'.repeat(15577) + '\'"';
  const psMemberUnclosedBraceDos = ('.\"${'.repeat(4090) + '"').slice(0, MAX);
  const psHereStringSubexprDos = ('@"\n$(').repeat(3200) + '\n"@';
  const psMemberBraceSubexprDos = '."${$('.repeat(2730) + '}"';
  const psHashChainDos = '.#'.repeat(2730) + '\n' + '#\n'.repeat(5450);
  const psBlockChainDos = '.<#'.repeat(1365) + '#>' + '<##>'.repeat(3070);
  const psHashSpaceDos = '.#'.repeat(2730) + '\n' + ' '.repeat(10900);
  const psBlockSpaceDos = '.<#'.repeat(1365) + '#>' + ' '.repeat(12280);
  const psHashMemberVarDos = '.#'.repeat(4095) + '\n"' + '$a'.repeat(4094) + '"';
  const psDeleteBlockMemberVarDos = '.delete.<#'.repeat(800) + '#>"' + '$a'.repeat(4000) + '"';
  const bashNestedBrace = ('find . -ex' + '${X:-'.repeat(2000) + '}'.repeat(2000) + 'ec rm {} +').slice(0, MAX);
  const bashNestedQuotes = ("bash -c 'sh -c \"echo " + 'a'.repeat(16000) + "\"'").slice(0, MAX);
  const dosSubst100 = '"$('.repeat(100) + 'echo hi' + ')"'.repeat(100);
  const dosBrace100 = '"${x:-'.repeat(100) + 'echo hi' + '}"'.repeat(100);
  const dosSubst16k = ('"$('.repeat(3276) + 'a' + ')"'.repeat(3276)).slice(0, MAX);
  const dosBrace16k = ('"${x:-'.repeat(2047) + 'a' + '}"'.repeat(2047)).slice(0, MAX);
  const bashNestedBraceList16k = '{' + '{'.repeat(8180) + '}'.repeat(8180) + ',b}';
  const bashEchoNestedBrace16k = 'echo ' + '{'.repeat(4000) + 'a'.repeat(8000) + ',}' + '}'.repeat(3999);
  const bashNestedSubshell16k = '('.repeat(5450) + 'a' + ');'.repeat(5449) + ')';
  const psDotSubexpr16k = '.$( '.repeat(4090);
  for (const [tool, cmd, label, limitMs, expectDanger] of [
    ['PowerShell', psTrimmed, 'PS-nested-16KB', 300, false],
    ['PowerShell', psUnclosed, 'PS-unclosed-16KB', 300, false],
    ['PowerShell', psUnclosedBlockComment, 'PS-unclosed-block-comment-16KB', 15, false],
    ['PowerShell', psClosedBlockComment, 'PS-closed-block-comment-16KB', 15, false],
    ['PowerShell', psDeleteBlockComment, 'PS-delete-block-comment-16KB', 15, false],
    ['PowerShell', psMemberSubexprDos, 'PS-member-subexpr-16KB', 30, null],
    ['PowerShell', psMemberSquoteDos, 'PS-member-squote-16KB', 15, null],
    ['PowerShell', psMemberUnclosedBraceDos, 'PS-member-unclosed-brace-16KB', 15, false],
    ['PowerShell', psHereStringSubexprDos, 'PS-herestring-subexpr-16KB', 15, false],
    ['PowerShell', psMemberBraceSubexprDos, 'PS-member-brace-subexpr-16KB', 15, null],
    ['PowerShell', psHashChainDos, 'PS-hash-chain-16KB', 15, false],
    ['PowerShell', psBlockChainDos, 'PS-block-chain-16KB', 15, false],
    ['PowerShell', psHashSpaceDos, 'PS-hash-space-16KB', 15, false],
    ['PowerShell', psBlockSpaceDos, 'PS-block-space-16KB', 15, false],
    ['PowerShell', psHashMemberVarDos, 'PS-hash-member-var-16KB', 15, false],
    ['PowerShell', psDeleteBlockMemberVarDos, 'PS-delete-block-member-var-16KB', 15, false],
    ['Bash', bashNestedBrace, 'Bash-brace-16KB', 300, true],
    ['Bash', bashNestedQuotes, 'Bash-nested-quotes-16KB', 300, false],
    ['Bash', dosSubst100, 'Bash-dos-subst-100', 50, false],
    ['Bash', dosBrace100, 'Bash-dos-brace-100', 50, false],
    ['Bash', dosSubst16k, 'Bash-dos-subst-16KB', 50, false],
    ['Bash', dosBrace16k, 'Bash-dos-brace-16KB', 50, false],
    ['Bash', bashNestedBraceList16k, 'Bash-nested-brace-list-16KB', 15, false],
    ['Bash', bashEchoNestedBrace16k, 'Bash-echo-nested-brace-16KB', 15, false],
    ['Bash', bashNestedSubshell16k, 'Bash-nested-subshell-16KB', 15, false],
    ['PowerShell', psDotSubexpr16k, 'PS-dot-subexpr-16KB', 15, false],
  ]) {
    assert.ok(Buffer.byteLength(cmd, 'utf8') <= MAX, `${label} 不应超 16KB`);
    for (const [fnName, fn] of [
      ['isHookConfirmCommand', m.isHookConfirmCommand],
      ['isConfirmCommand', m.isConfirmCommand],
      ['isNarrowConfirmCommand', m.isNarrowConfirmCommand],
      ['isDangerousCommand', m.isDangerousCommand],
    ]) {
      const t0 = performance.now();
      const res = fn(tool, B(cmd));
      const ms = performance.now() - t0;
      assert.ok(ms < limitMs, `${label} ${fnName} 耗时 ${ms.toFixed(1)}ms >= ${limitMs}ms`);
      if (fnName === 'isDangerousCommand' && expectDanger !== null) {
        assert.equal(res, expectDanger, `${label} isDangerousCommand 应为 ${expectDanger}`);
      }
    }
  }
});

console.log(`check-r254-perm-hardening: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
