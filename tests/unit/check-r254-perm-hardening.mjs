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
    !/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/.test(src),
    '源码不得含字面不可见字符'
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

check('16 KB 性能预算(含 PowerShell 深嵌套与未闭合构造):全量单次 < 300ms 且无异常', () => {
  const MAX = m.CONFIRM_COMMAND_MAX_BYTES;
  const psNested = 'Write-Output ' + '$('.repeat(4000) + 'Get-Date' + ')'.repeat(4000);
  const psTrimmed = psNested.slice(0, MAX);
  const psUnclosed = ('Get-Process | ForEach-Object { ').repeat(600).slice(0, MAX);
  const bashNestedBrace = ('find . -ex' + '${X:-'.repeat(2000) + '}'.repeat(2000) + 'ec rm {} +').slice(0, MAX);
  for (const [tool, cmd, label] of [
    ['PowerShell', psTrimmed, 'PS-nested-16KB'],
    ['PowerShell', psUnclosed, 'PS-unclosed-16KB'],
    ['Bash', bashNestedBrace, 'Bash-brace-16KB'],
  ]) {
    assert.ok(Buffer.byteLength(cmd, 'utf8') <= MAX, `${label} 不应超 16KB`);
    for (const [fnName, fn] of [
      ['isHookConfirmCommand', m.isHookConfirmCommand],
      ['isConfirmCommand', m.isConfirmCommand],
      ['isNarrowConfirmCommand', m.isNarrowConfirmCommand],
      ['isDangerousCommand', m.isDangerousCommand],
    ]) {
      const t0 = performance.now();
      fn(tool, B(cmd));
      const ms = performance.now() - t0;
      assert.ok(ms < 300, `${label} ${fnName} 耗时 ${ms.toFixed(1)}ms >= 300ms`);
    }
  }
});

console.log(`check-r254-perm-hardening: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
