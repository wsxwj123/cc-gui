#!/usr/bin/env node
// r225 T1:server/utils/perm-shared.js 的共用纯函数 —— 删除闭集(正反例取自 .devflow/r225-spike/delete-cmd-table-v2.mjs,含 Windows 写法)、
// 文件破坏项、强制确认判定、档位宽窄与提权判据、执行前检查规则阶段(nativeModeHookDecision)。
// node tests/unit/check-r225-perm-shared.mjs
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { readFileSync } from 'node:fs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const m = await import(join(root, 'server/utils/perm-shared.js'));
let failed = 0;
const check = (name, fn) => {
  try { fn(); console.log(`  ✓ ${name}`); } catch (e) { failed += 1; console.log(`  ✗ ${name}\n      ${String(e.message).split('\n')[0]}`); }
};
const B = (command) => ({ command });

const yes = ['rm e.txt', 'rm -rf d', 'rmdir d', '\\rm x', 'command rm x', 'rm /abs/x', '/bin/rm x', 'cd a && rm x', 'ls; rm x', 'true || rm x', 'echo $(rm x)', '(rm x)', 'FOO=1 rm x', 'env rm x', 'sudo rm x', 'sudo -n rm x', 'nohup rm x &', 'if true; then rm x; fi', 'for f in *; do rm $f; done', 'a\nrm y', '`rm x`', 'time rm x', 'RM x', '{ rm x; }'];
const no = ['mkdir m', 'touch t', 'cp a b', 'mv a b', 'echo x > f', 'echo rm x', 'git rm x', 'npm run rmdist', 'perform', 'cat rm.txt', 'ls rmdir/', 'grep -r "rm " .', 'find . -delete', 'echo a | xargs rm', 'cd rd && ls', 'del a.txt', 'git status'];
const psYes = ['Remove-Item a.txt', 'ri a.txt', 'Get-ChildItem *.tmp | Remove-Item', 'rm -Recurse d', 'cmd /c del a.txt', 'rd /s d'];
const psNo = ['Get-ChildItem', 'New-Item x -ItemType File', 'Copy-Item a b', 'Write-Output "trim"', 'Set-Content a.txt x'];

check(`删除闭集:Bash 正例 ${yes.length} 条全命中、反例 ${no.length} 条全不命中`, () => {
  assert.deepEqual(yes.filter((c) => !m.NATIVE_AUTO_DELETE.test(c)), [], '漏判');
  assert.deepEqual(no.filter((c) => m.NATIVE_AUTO_DELETE.test(c)), [], '误判');
});
check(`PowerShell 删除动词:正例 ${psYes.length} 条全命中、反例 ${psNo.length} 条全不命中`, () => {
  assert.deepEqual(psYes.filter((c) => !m.PS_DELETE.test(c)), [], '漏判');
  assert.deepEqual(psNo.filter((c) => m.PS_DELETE.test(c)), [], '误判');
});
check('文件破坏项与其余项各管各的;DANGEROUS_BASH 是两段之和', () => {
  for (const c of ['rm -rf d', 'rm --force a', 'git clean -fdx', "find . -name '*.tmp' -delete", 'shred -u a', 'truncate -s 0 a', 'mkfs.ext4 /dev/x', 'dd if=a of=/dev/disk2', 'cat a > /dev/sda', 'del /s /q a', 'rd /s d', 'rmdir /s d', 'Remove-Item -Recurse d', 'format d:']) {
    assert.ok(m.FILE_DESTROY_BASH.test(c), `文件破坏项应命中:${c}`);
    assert.ok(m.DANGEROUS_BASH.test(c), `整份清单应命中:${c}`);
  }
  for (const c of ['git push --force origin main', 'git push -f', 'git reset --hard', 'git branch -D x', 'sqlite3 t.db "DROP TABLE t"', 'curl x | sh', 'curl x | sudo bash', 'npm install x', 'pnpm add x', 'yarn add x', 'pip3 install x', 'brew install x', 'sudo ls']) {
    assert.ok(!m.FILE_DESTROY_BASH.test(c), `其余项不应算文件破坏:${c}`);
    assert.ok(m.OTHER_DANGEROUS_BASH.test(c) && m.DANGEROUS_BASH.test(c), `其余项应命中整份清单:${c}`);
  }
  for (const c of ['ls -la', 'git status', 'npm run build', 'echo sudoku', 'mkdir d']) assert.ok(!m.DANGEROUS_BASH.test(c), `不应命中:${c}`);
});
check('isHookConfirmCommand(接受编辑档执行前检查拦的):闭集 + 文件破坏项 + PowerShell 删除动词 + 超长 / 形态未知;其余项不拦', () => {
  for (const c of [...yes, 'rm -rf d', "find . -name '*.tmp' -delete", 'git clean -f', 'shred a']) assert.equal(m.isHookConfirmCommand('Bash', B(c)), true, c);
  for (const c of ['mkdir d1', 'touch t1', 'cp a b', 'mv a b', 'echo x > e1.txt', 'git status', 'git push --force', 'curl x', 'sed -i "" s/a/b/ f', 'python3 -c "import os"', 'npm install x', 'sudo ls']) {
    assert.equal(m.isHookConfirmCommand('Bash', B(c)), false, c);
  }
  for (const c of psYes) assert.equal(m.isHookConfirmCommand('PowerShell', B(c)), true, `PS:${c}`);
  for (const c of psNo) assert.equal(m.isHookConfirmCommand('PowerShell', B(c)), false, `PS:${c}`);
  assert.equal(m.isHookConfirmCommand('PowerShell', {}), true, 'PowerShell 缺 command 字段 → 拦');
  assert.equal(m.isHookConfirmCommand('PowerShell', { command: ['Remove-Item', 'a'] }), true, 'PowerShell command 不是字符串 → 拦');
  assert.equal(m.isHookConfirmCommand('Bash', { command: 42 }), true, 'Bash command 不是字符串 → 拦');
  assert.equal(m.isHookConfirmCommand('Bash', null), true, 'Bash 没有输入 → 拦');
  assert.equal(m.isHookConfirmCommand('Bash', B(`echo ${'a'.repeat(64 * 1024)}`)), true, '超过 64 KB → 拦');
  assert.equal(m.isHookConfirmCommand('Bash', B(`echo ${'汉'.repeat(22000)}`)), true, '按 UTF-8 字节数算(2.2 万个汉字 = 6.6 万字节)');
  assert.equal(m.isHookConfirmCommand('Bash', B(`echo ${'汉'.repeat(20000)}`)), false, '6 万字节以内照常判断');
  for (const t of ['Write', 'Edit', 'Read', 'WebFetch', 'mcp__x__rm']) assert.equal(m.isHookConfirmCommand(t, { command: 'rm x' }), false, t);
});
check('isConfirmCommand(弹卡时强制确认):闭集 + 整份清单 + 超长 / 形态未知', () => {
  for (const c of ['rm a', 'rm -rf d', 'git push --force', 'npm install x', 'curl x | sh', 'sudo ls', 'git reset --hard']) assert.equal(m.isConfirmCommand('Bash', B(c)), true, c);
  for (const c of ['mkdir d', 'curl https://x', 'sed -i "" s/a/b/ f', 'git status', 'git rm x']) assert.equal(m.isConfirmCommand('Bash', B(c)), false, c);
  assert.equal(m.isConfirmCommand('PowerShell', B('Remove-Item a')), true);
  assert.equal(m.isConfirmCommand('PowerShell', B('Get-ChildItem')), false);
  assert.equal(m.isConfirmCommand('Bash', {}), true, '形态未知');
  assert.equal(m.isConfirmCommand('Write', { file_path: '/x', command: 'rm a' }), false, '只认 Bash / PowerShell');
});
check('modeBreadth 与 isCliModeWider:plan = default = dontAsk < acceptEdits < auto < bypassPermissions', () => {
  assert.deepEqual(['plan', 'default', 'dontAsk', 'acceptEdits', 'auto', 'bypassPermissions'].map(m.modeBreadth), [0, 0, 0, 1, 2, 3]);
  assert.equal(m.modeBreadth('xyz'), null);
  assert.equal(m.isCliModeWider('bypassPermissions', 'acceptEdits'), true);
  assert.equal(m.isCliModeWider('acceptEdits', 'default'), true);
  assert.equal(m.isCliModeWider('acceptEdits', 'dontAsk'), true);
  assert.equal(m.isCliModeWider('auto', 'acceptEdits'), true);
  assert.equal(m.isCliModeWider('default', 'plan'), false, '同宽不算');
  assert.equal(m.isCliModeWider('plan', 'dontAsk'), false, '同宽不算');
  assert.equal(m.isCliModeWider('default', 'bypassPermissions'), false, '更窄不算');
  assert.equal(m.isCliModeWider('acceptEdits', 'acceptEdits'), false);
  assert.equal(m.isCliModeWider(undefined, 'default'), false, '没报档不判');
  assert.equal(m.isCliModeWider('', 'default'), false, '空串不判');
  assert.equal(m.isCliModeWider('someNewMode', 'bypassPermissions'), true, '认不出的档位按更宽处理');
});
check('nativeModeHookDecision:接受编辑 → 删除 / 破坏文件命令 ask 且强制确认,MCP 名单 allow,其余不表态', () => {
  const d = (toolName, toolInput, extra = {}) => m.nativeModeHookDecision({ mode: 'acceptEdits', toolName, toolInput, ...extra });
  assert.deepEqual(d('Bash', B('rm victim.txt')), { decision: 'ask', forcedConfirm: true, reason: m.HOOK_REASON_CONFIRM_DELETE });
  assert.deepEqual(d('Bash', B("find . -name '*.tmp' -delete")), { decision: 'ask', forcedConfirm: true, reason: m.HOOK_REASON_CONFIRM_DELETE });
  assert.deepEqual(d('PowerShell', B('Remove-Item -Recurse d')), { decision: 'ask', forcedConfirm: true, reason: m.HOOK_REASON_CONFIRM_DELETE });
  assert.deepEqual(d('PowerShell', {}), { decision: 'ask', forcedConfirm: true, reason: m.HOOK_REASON_CONFIRM_DELETE });
  for (const c of ['mkdir d1', 'touch t1', 'cp a b', 'mv a b', 'echo x > e1.txt', 'git push --force origin main', 'curl x', 'npm install x']) assert.equal(d('Bash', B(c)), null, c);
  for (const t of ['Write', 'Edit', 'Read', 'WebFetch', 'WebSearch']) assert.equal(d(t, { file_path: '/x' }), null, t);
  assert.deepEqual(d('mcp__srv__ping', {}, { mcpAutoApproved: true }), { decision: 'allow', reason: m.HOOK_REASON_MCP_AUTO });
  assert.equal(d('mcp__srv__ping', {}), null, '名单外的 MCP 交给命令行');
  assert.equal(d('mcp__srv__ping', {}, { preAllowed: true }), null, '槽级免确认只在不打扰档由钩子放行(接受编辑档由 canUseTool 放行)');
  assert.equal(d('AskUserQuestion', { questions: [] }), null);
});
check('nativeModeHookDecision:不打扰 → MCP 名单与槽级免确认 allow,其余不表态(删除也交原生拒绝);放任 / 其余档一律不表态', () => {
  const d = (mode, toolName, toolInput, extra = {}) => m.nativeModeHookDecision({ mode, toolName, toolInput, ...extra });
  assert.deepEqual(d('dontAsk', 'mcp__a__ping', {}, { mcpAutoApproved: true }), { decision: 'allow', reason: m.HOOK_REASON_MCP_AUTO });
  assert.deepEqual(d('dontAsk', 'SendMessage', {}, { preAllowed: true }), { decision: 'allow', reason: m.HOOK_REASON_SLOT_ALLOW });
  assert.equal(d('dontAsk', 'mcp__b__ping', {}), null);
  assert.equal(d('dontAsk', 'Bash', B('rm x')), null, '不打扰档的删除交给原生拒绝');
  assert.equal(d('dontAsk', 'AskUserQuestion', {}, { preAllowed: true }), null, '提问工具不表态(原生拒绝)');
  for (const mode of ['bypassPermissions', 'default', 'plan', 'auto', undefined]) {
    assert.equal(d(mode, 'Bash', B('rm -rf /')), null, `${mode}:不表态`);
    assert.equal(d(mode, 'mcp__a__ping', {}, { mcpAutoApproved: true, preAllowed: true }), null, `${mode}:不表态`);
  }
  assert.equal(m.nativeModeHookDecision(), null, '没给参数也不抛');
});
check('NATIVE_GUI_MODES 只含三档', () => {
  assert.deepEqual([...m.NATIVE_GUI_MODES].sort(), ['acceptEdits', 'bypassPermissions', 'dontAsk']);
});
check('模块零 node 依赖(前端经 vite 直接引用)', () => {
  const src = readFileSync(join(root, 'server/utils/perm-shared.js'), 'utf8');
  assert.ok(!/^\s*import\s/m.test(src) && !/require\(/.test(src), '不应 import 任何模块');
});

// r225 安全修复二:命令位置上的词认不准就问(主会话指定的 11 条 + 4 条不受影响,另加分段、替换、heredoc、前缀选项)。
const unclearYes = ['"rm" f', "r''m f", '\\rm f', "$'rm' f", 'command rm f', 'env rm f', 'sudo rm f', 'X=1 rm f', "bash -c 'rm f'", 'eval rm f', '$CMD f',
  'ls && "rm" f', 'ls | r""m f', 'ls; \\rm f', 'false || $X f', 'if true; then "rm" f; fi', 'echo $("rm" f)', 'echo `\\rm f`', "cat <(r''m f)",
  'bash -lc "rm -r d"', 'sh -c "$X"', "eval 'r''m' f", 'cat x | bash', "bash <<'EOF'\nls\nEOF", '{rm,f}', '/bin/r? f', 'cat <<EOF\n$(rm f)\nEOF',
  'cat <<E"O"F\nx\nEOF\n"rm" f', 'echo "abc', 'echo $(ls', 'sudo -u root ls', "env -S 'rm f'", 'nohup "rm" f &', 'time -p \\rm f', 'r\\\nm f', 'exec rm f',
  'command -p rm f', 'env -i FOO=1 rm f', 'echo "$(eval \\"rm\\" f)"', 'f() { "rm" x; }', 'echo ok\n"rm" f'];
const unclearNo = ['ls -la', 'git status', 'mkdir d', 'echo x > f', 'git commit -m "fix: \\"x\\""', "cat > f <<'EOF'\n\"rm\" x\nEOF", 'echo $((i * 2))',
  '[ -f x ] && echo y', '[[ -d d ]] || mkdir d', 'for f in *.md; do wc -l "$f"; done', 'command -v git', 'FOO=$(pwd) make', "find . -name '*.js' -exec grep -l foo {} \;",
  'bash scripts/build.sh', 'ls 2>&1 | head', 'echo a &> log', 'echo "$HOME" >> "out file"', "awk '{print $1}' f", 'cd "/a b" && ls # 注释 "rm"', 'X="a b" node app.js',
  "printf '%s\\n' a | sort", 'echo $(date) > t', 'cat <<-EOF\n\tbody\n\tEOF\nls', 'while read -r l; do echo "$l"; done < in', "sh -c 'ls -la'", 'echo `pwd`'];
check(`命令词认不准就问:${unclearYes.length} 条要确认、${unclearNo.length} 条不受影响`, () => {
  for (const c of unclearYes) {
    assert.equal(m.bashCommandUnclear(c), true, `应认不准:${JSON.stringify(c)}`);
    assert.equal(m.isHookConfirmCommand('Bash', { command: c }), true, `执行前检查应拦:${JSON.stringify(c)}`);
    assert.equal(m.isConfirmCommand('Bash', { command: c }), true, `弹卡应强制确认:${JSON.stringify(c)}`);
  }
  for (const c of unclearNo) {
    assert.equal(m.bashCommandUnclear(c), false, `不应认不准:${JSON.stringify(c)}`);
    assert.equal(m.isHookConfirmCommand('Bash', { command: c }), false, `执行前检查不应拦:${JSON.stringify(c)}`);
  }
  assert.equal(m.bashCommandUnclear(undefined), true);
  const d = m.nativeModeHookDecision({ mode: 'acceptEdits', toolName: 'Bash', toolInput: { command: '"rm" f' } });
  assert.equal(d?.decision, 'ask'); assert.equal(d?.forcedConfirm, true);
  assert.equal(m.nativeModeHookDecision({ mode: 'acceptEdits', toolName: 'Bash', toolInput: { command: 'ls -la' } }), null);
  const deep = 'echo ' + '$('.repeat(5) + 'ls' + ')'.repeat(5);
  assert.equal(m.bashCommandUnclear(deep), true, '命令替换套超过 3 层按认不准');
  const big = 'echo "' + 'x'.repeat(60000) + '"';
  const t0 = Date.now(); assert.equal(m.bashCommandUnclear(big), false); assert.ok(Date.now() - t0 < 500, '长命令应线性时间');
});

// r225 9.10 第 20a 条:命令行 2.1.334「接受编辑」档放行判定(SA())先剥 timeout <时长>、time、nice、stdbuf、nohup、command、builtin、noglob
// 再看首词;执行前检查照剥(另有 env、sudo、exec),剥完再判删除闭集、文件破坏项与「认不准」。
const prefixPlain = ['timeout 5 rm a.txt', 'timeout 5s rm a', 'timeout 1.5m rm a', 'timeout -s KILL 5 rm a', 'timeout -sKILL 5 rm a', 'timeout -k 2 5 rm a',
  'timeout -k2 5 rm a', 'timeout --signal=TERM 5 rm a', 'timeout --signal TERM 5 rm a', 'timeout --kill-after=1 5 rm a', 'timeout --preserve-status --foreground -v 5 rm a',
  'timeout -- 5 rm a', 'nice rm a.txt', 'nice -n 5 rm a', 'nice -n -5 rm a', 'nice -n5 rm a', 'nice -5 rm a', 'nice --adjustment=5 rm a', 'nice --adjustment 5 rm a',
  'nice -- rm a', 'stdbuf -oL rm a', 'stdbuf -o L rm a', 'stdbuf -i0 -e0 rm a', 'stdbuf --output=L rm a', 'stdbuf --error 0 rm a', 'noglob rm a', 'builtin command rm a',
  'builtin -- command rm a', 'sudo timeout 5 rm a', 'timeout 5 sudo rm a', 'env FOO=1 nice -n 5 rm a', 'nohup timeout -s KILL 5 command rm a &', 'time nice stdbuf -oL rm a',
  'exec timeout 5 rm a', 'X=1 noglob nice rm a', 'ls && timeout 5 rm a', 'if true; then nice rm a; fi', 'echo $(timeout 5 rm a)', 'timeout 5 rm -rf d', 'nice rmdir d', 'timeout 5 /bin/rm a'];
const prefixTricky = ['timeout 5 "rm" a', "nice 'rm' a", 'stdbuf -oL \\rm a', 'noglob r""m a', '"timeout" 5 rm a', "'nice' rm a", '\\timeout 5 rm a', "builtin 'command' rm a",
  'timeout --frobnicate 5 rm a', 'timeout "5" rm a', 'timeout $T rm a', 'timeout .5 rm a', 'nice --adj=5 rm a', 'stdbuf --weird rm a', 'nice -n 5 -x ls', 'timeout --foo 5 ls',
  'nice --bogus ls', 'timeout -vk5 5 ls', 'timeout 5 find . -delete', 'nice git clean -fd', 'stdbuf -oL shred a'];
const prefixNo = ['timeout 5 ls', 'timeout -s KILL 5 make', 'nice -n 5 make', 'nice ls', 'stdbuf -oL tail -f log', 'noglob ls *.md', 'builtin echo rm', 'timeout 5 echo rm a',
  'nice git rm x', 'command -v rm', 'timeout 5 mkdir d', 'nice touch t', 'timeout 5 cp a b', 'nohup nice mv a b', "timeout 5 sed -i '' s/a/b/ f", 'nice -n 10 npm run build', 'timeout 5'];
check(`第 20a 条前缀:${prefixPlain.length} 条常规写法删除闭集命中、${prefixTricky.length} 条引号 / 认不出的选项 / 文件破坏项照样拦、${prefixNo.length} 条不受影响`, () => {
  assert.deepEqual(prefixPlain.filter((c) => !m.NATIVE_AUTO_DELETE.test(c)), [], '删除闭集漏判');
  for (const c of [...prefixPlain, ...prefixTricky]) {
    assert.equal(m.isHookConfirmCommand('Bash', B(c)), true, `执行前检查应拦:${JSON.stringify(c)}`);
    assert.equal(m.isConfirmCommand('Bash', B(c)), true, `弹卡应强制确认:${JSON.stringify(c)}`);
    assert.deepEqual(m.nativeModeHookDecision({ mode: 'acceptEdits', toolName: 'Bash', toolInput: B(c) }),
      { decision: 'ask', forcedConfirm: true, reason: m.HOOK_REASON_CONFIRM_DELETE }, `接受编辑档应 ask:${JSON.stringify(c)}`);
  }
  for (const c of prefixNo) {
    assert.equal(m.NATIVE_AUTO_DELETE.test(c), false, `删除闭集不应命中:${JSON.stringify(c)}`);
    assert.equal(m.bashCommandUnclear(c), false, `不应认不准:${JSON.stringify(c)}`);
    assert.equal(m.isHookConfirmCommand('Bash', B(c)), false, `执行前检查不应拦:${JSON.stringify(c)}`);
  }
  // sed -i 由命令行自己判断:它的 sed 检查同样先经 SA() 剥前缀(2.1.334 Kmo),执行前检查不表态,前缀前后一致
  for (const c of ["sed -i '' s/a/b/ f", "timeout 5 sed -i '' s/a/b/ f", "nice -n 5 sed -i '' s/a/b/ f"]) {
    assert.equal(m.nativeModeHookDecision({ mode: 'acceptEdits', toolName: 'Bash', toolInput: B(c) }), null, c);
    assert.equal(m.isConfirmCommand('Bash', B(c)), false, c);
  }
});
check('第 20a 条前缀:长串前缀与选项仍是线性时间(删除闭集正则与命令词检查)', () => {
  const inputs = ['timeout ' + '-k1 '.repeat(15000) + 'x', 'stdbuf ' + '-oL '.repeat(15000) + 'x', ';timeout -v'.repeat(5000), 'nice -n 1 '.repeat(6000) + 'ls',
    'timeout -k '.repeat(6000) + '5 ls', 'X=1 '.repeat(15000) + 'ls'];
  for (const s of inputs) {
    const t0 = Date.now();
    m.NATIVE_AUTO_DELETE.test(s); m.bashCommandUnclear(s);
    assert.ok(Date.now() - t0 < 500, `用时过长:${s.slice(0, 24)}…(${s.length} 字符)`);
  }
});

// r225 9.10 第 20b 条:PowerShell 命令含反引号、& 调用运算符或语句以 . 点调用开头 → 「接受编辑」档一律询问(Windows 未实测,单测覆盖)。
const psUnclearYes = ['r`m a.txt', 'Re`move-Item a.txt', "& 'rm' a.txt", '& ("Re"+"move-Item") a', '& $cmd a', '$x = & Get-Item a', 'Get-Date & Remove-Item a',
  '. rm a.txt', '.("rm") a', ". 'Remove-Item' a", '.$cmd a', 'Get-Date; . Remove-Item a', '{ . rm a }', 'Write-Output "a`nb"', '&{ rm a }'];
const psUnclearNo = ['Get-ChildItem', 'npm test 2>&1', 'npm test *>&1', 'cd x && npm test', '.\\build.ps1', './build.ps1', '..\\tools\\x.ps1', 'Write-Output .5',
  'New-Item x -ItemType File', 'git status || echo fail', 'Get-Content a.txt | Select-String "x"'];
check(`第 20b 条 PowerShell 认不准:${psUnclearYes.length} 条询问(强制确认)、${psUnclearNo.length} 条不受影响`, () => {
  for (const c of psUnclearYes) {
    assert.equal(m.PS_UNCLEAR.test(c), true, `应认不准:${JSON.stringify(c)}`);
    assert.equal(m.isHookConfirmCommand('PowerShell', B(c)), true, `执行前检查应拦:${JSON.stringify(c)}`);
    assert.equal(m.isConfirmCommand('PowerShell', B(c)), true, `弹卡应强制确认:${JSON.stringify(c)}`);
    assert.deepEqual(m.nativeModeHookDecision({ mode: 'acceptEdits', toolName: 'PowerShell', toolInput: B(c) }),
      { decision: 'ask', forcedConfirm: true, reason: m.HOOK_REASON_CONFIRM_DELETE }, `接受编辑档应 ask:${JSON.stringify(c)}`);
  }
  // 第 20b 条再追加改白名单后,这里只核 PS_UNCLEAR 本身;执行前检查是否拦由下面的白名单用例核(其中管道、&&、2>&1 改为询问)
  for (const c of psUnclearNo) assert.equal(m.PS_UNCLEAR.test(c), false, `PS_UNCLEAR 不应命中:${JSON.stringify(c)}`);
  for (const mode of ['dontAsk', 'bypassPermissions', 'default']) assert.equal(m.nativeModeHookDecision({ mode, toolName: 'PowerShell', toolInput: B('r`m a') }), null, `${mode} 不表态`);
  assert.equal(m.isHookConfirmCommand('Bash', B('echo `pwd`')), false, '只管 PowerShell 工具;Bash 的反引号按命令替换另查');
  assert.ok(!/\(\?<[=!]/.test(m.PS_UNCLEAR.source), '不用后行断言(前端老 WebKit 解析不了)');
});

// r225 第 20b 条追加:命令名中间夹引号(含 Unicode 引号)、词中间的 $、更多点调用位置 → 认不准(Windows 未实测,单测覆盖)。
const [LSQ, RSQ, LDQ, RDQ, LOWDQ] = [0x2018, 0x2019, 0x201c, 0x201d, 0x201e].map((c) => String.fromCharCode(c));
const ps2Yes = ["Re'move-Item' a.txt", 'R"emove-Item" a.txt', `Re${LSQ}move-Item${RSQ} a.txt`, "return R'emove-Item' a.txt", "$c='x'; $null = . R'i' a.txt",
  `R${LDQ}emove-Item${RDQ} a`, 'Remove$x a', 'Get-Item a$b', '$x = . rm a', '$x = .$c a', 'a, . rm b', "Get-Date\r. rm a", 'if ($y) { 1 } . rm a', '(1) . rm a',
  'x || . rm a', 'return . rm a', 'Throw . rm a', `$x = .${LSQ}rm${RSQ} a`, `. ${LOWDQ}rm${RDQ} a`, 'Write-Output "$(Remove-Item a)"', "@'\nx\n'@ | Set-Content f", "Get-Item 'a"];
// 第 20b 条再追加改白名单后,原反例里的 Unicode 引号、单引号转义、变量、管道写法改为询问(移到下面白名单用例的「多问」一组)
const ps2No = ['Get-ChildItem . -Recurse', "New-Item -Path 'a b.txt'", 'Copy-Item "x y.txt" z.txt'];
check(`第 20b 条追加:PowerShell 命令名夹引号 / 词中 $ / 更多点调用:${ps2Yes.length} 条询问、${ps2No.length} 条不受影响`, () => {
  for (const c of ps2Yes) {
    assert.equal(m.psCommandUnclear(c), true, `应认不准:${JSON.stringify(c)}`);
    assert.equal(m.isHookConfirmCommand('PowerShell', B(c)), true, `执行前检查应拦:${JSON.stringify(c)}`);
    assert.equal(m.isConfirmCommand('PowerShell', B(c)), true, `弹卡应强制确认:${JSON.stringify(c)}`);
  }
  for (const c of [...ps2No, ...psNo]) {
    assert.equal(m.psCommandUnclear(c), false, `不应认不准:${JSON.stringify(c)}`);
    assert.equal(m.isHookConfirmCommand('PowerShell', B(c)), false, `执行前检查不应拦:${JSON.stringify(c)}`);
  }
  assert.equal(m.psCommandUnclear(42), true, 'command 不是字符串 → 认不准');
  assert.ok(!/\(\?<[=!]/.test(m.PS_UNCLEAR.source), '不用后行断言');
});

// r225 第 20b 条再追加:PowerShell 白名单 —— 本轮报过的绕过写法全部询问;普通写法不拦;比原生多问的常见写法单列(已知局限)。
const psWlYes = ['Microsoft.PowerShell.Management\\"Re"\'move-Item\' a.txt', "$x=1; exit . 'Remove-Item' a", 'Microsoft.PowerShell.Management\\Remove-Item a.txt',
  "'Remove-Item' a", 'Get-Item a; Remove-Item b', `Remove${String.fromCharCode(0x2013)}Item a`, 'exit . rm a', '. x.ps1', ". 'x.ps1'", 'Get-Item a' + String.fromCharCode(0xa0) + 'b',
  ...ps2Yes, ...psUnclearYes, ...psYes];
const psWlNo = ["New-Item -ItemType File 'a b.txt'", 'Copy-Item "x y.txt" z.txt', 'Get-ChildItem . -Recurse', 'Move-Item a.txt 子目录\\b.txt', '.\\build.ps1',
  'Write-Output .5', 'New-Item x -ItemType File', 'Get-ChildItem', 'Copy-Item a b', 'Set-Content a.txt x', "Write-Output 'a b'", 'Get-Content -Path C:\\x\\a.txt'];
const psWlMore = ['npm test 2>&1', 'cd x && npm test', 'git status || echo fail', 'Get-Content a.txt | Select-String "x"', 'Get-Process | Sort-Object CPU', '$x = 1; Get-Item $x',
  '$env:PATH', 'Get-Item -Path:$p', "Get-Item -Path:'x'", "@('a', 'b') | ForEach-Object { $_ }", 'Write-Output "v=$x"', `Write-Output ${LDQ}hello${RDQ}`, "Write-Output 'it''s'", 'Get-Item' + String.fromCharCode(9) + 'a.txt'];
check(`第 20b 条再追加 PowerShell 白名单:${psWlYes.length} 条绕过写法询问、${psWlNo.length} 条普通写法不拦、${psWlMore.length} 条常见写法比原生多问(已知局限)`, () => {
  for (const c of [...psWlYes, ...psWlMore]) {
    assert.equal(m.psCommandUnclear(c), true, `应询问:${JSON.stringify(c)}`);
    assert.equal(m.isHookConfirmCommand('PowerShell', B(c)), true, `执行前检查应拦:${JSON.stringify(c)}`);
    assert.equal(m.isConfirmCommand('PowerShell', B(c)), true, `弹卡应强制确认:${JSON.stringify(c)}`);
  }
  for (const c of psWlNo) {
    assert.equal(m.psCommandUnclear(c), false, `不应拦:${JSON.stringify(c)}`);
    assert.equal(m.nativeModeHookDecision({ mode: 'acceptEdits', toolName: 'PowerShell', toolInput: B(c) }), null, `接受编辑档不表态:${JSON.stringify(c)}`);
  }
});

// r225 9.10 第 20d 条:同一条命令里有 $( 命令替换又有 heredoc → 认不准(heredoc 正文里的 ) 会让命令替换的切分提前收尾)。
// 第 26 条收窄:先剔除 heredoc 正文再判定,原来认不准的 8 条里 7 条改为不受影响(移到 hdNo 末尾);算术左移 $((1 << 2)) 的 << 按 heredoc 读、
// 找不到结束行,仍认不准。
const hdYes = ['echo $((1 << 2))'];
const hdNo = ["cat > a.sh <<'EOF'\necho $(date)\nEOF", "cat > README.md <<'EOF'\n```js\nx()\n```\nEOF", 'echo $(date) > f', 'cat <<< "$(date)"', 'echo \'$(\' && cat <<\'EOF\'\nx\nEOF',
  "cat > a.sh <<'EOF'\nx=$(pwd)\nEOF\nchmod +x a.sh",
  'echo "$(cat <<\'EOF\'\na ) b\nEOF\n)" && ls', "git commit -m \"$(cat <<'EOF'\nfix: x\nEOF\n)\"", "x=$(date); cat <<'EOF' > f\nbody\nEOF",
  'cat <<EOF $(echo x)\nbody\nEOF', "cat <(cat <<'EOF'\n)\nEOF\n)", 'echo $(cat <<-EOF\n\tx\n\tEOF\n)', "cat <<'EOF' > f\nbody\nEOF\necho \"n=$(wc -l < f)\""];
check(`第 20d 条 $( 与 heredoc:${hdYes.length} 条认不准、${hdNo.length} 条不受影响`, () => {
  for (const c of hdYes) {
    assert.equal(m.bashCommandUnclear(c), true, `应认不准:${JSON.stringify(c)}`);
    assert.equal(m.isHookConfirmCommand('Bash', B(c)), true, `执行前检查应拦:${JSON.stringify(c)}`);
  }
  for (const c of hdNo) {
    assert.equal(m.bashCommandUnclear(c), false, `不应认不准:${JSON.stringify(c)}`);
    assert.equal(m.isHookConfirmCommand('Bash', B(c)), false, `执行前检查不应拦:${JSON.stringify(c)}`);
  }
});

// r225 9.10 第 26 条:执行前检查先剔除 heredoc 正文再判定。结束词带引号或反斜杠的正文按字面剔除,删除判定与认不准判定都看不到;
// 不带引号的正文里有 $(、反引号、${ 按认不准;找不到结束行按认不准(<<- 只去行首制表符,空格不算);<<< 不是 heredoc;heredoc 之外的 rm 照常命中。
const hd26Ask = ["git commit -m \"$(cat <<EOF\nrun $(rm x)\nEOF\n)\"", "cat <<EOF > f\n`date`\nEOF", "cat <<EOF > f\n${HOME}\nEOF", "git commit -m \"$(cat <<'EOF'\nfix: x\n)\"",
  "cat <<'EOF'\nbody", "cat <<-'EOF' > f\n\tbody\n  EOF\n"];
const hd26RmOutside = ["git commit -m \"$(cat <<'EOF'\nfix: x\nEOF\n)\" && rm -rf build", "cat <<'EOF' > f\nbody\nEOF\nrm f"];
// 本轮另加的认不准情形:正文行尾反斜杠续行、结束词以反斜杠换行结尾、结束词后紧跟 \r(shell 把 \r 算进结束词)、$[ 算术展开;
// 本扫描可能与 shell 切分不一致的写法(case 分支的 )、紧跟 ) 的 #、反引号替换、${…} 里的引号)与 heredoc 同时出现;
// 正文开始前的换行在引号或里层括号里;括号层收尾时 heredoc 还没读正文。
const hd26Extra = ["cat <<EOF\nE\\\nOF\n\"rm\" x\nEOF", "cat <<EOF\\\nX; \"rm\" f\nbody\nEOFX", "cat <<EOF\r\nEOF\r\n\"rm\" f\nEOF", "cat <<EOF\n$[1+2]\nEOF",
  "echo \"$(case a in a) echo \" <<'EOF' \";; esac)\"\n\"rm\" f\nEOF", "(ls)#'\ncat <<'EOF'\nx\nEOF", "echo `date`; cat <<'EOF'\nx\nEOF", "cat > \"${D:-\"/tmp\"}/f\" <<'EOF'\nx\nEOF",
  "cat <<'EOF' \"a\nb\"\nbody\nEOF", "cat <<'EOF'; (ls\n)\nbody\nEOF", "echo $(cat <<'EOF')\nbody\nEOF"];
const hd26No = ["git commit -m \"$(cat <<'EOF'\nfix: handle edge case )\n\nrun $(rm x) later\nrm stale\nEOF\n)\"", "git commit -m \"$(cat <<\"EOF\"\nfix: x )\nrm stale\nEOF\n)\"",
  "git commit -m \"$(cat <<\\EOF\nfix: $(rm x) `y` ${z} )\nEOF\n)\"", "git commit -m \"$(cat <<-'EOF'\n\tfix: x )\n\trm stale\n\tEOF\n)\"", 'cat <<< "x"', 'cat <<< "x" && ls',
  "cat <<'EOF' \\\n> f\nrm x\nEOF", "cat <<A <<'B'\nrm a\nA\nrm b\nB\nls", 'echo "$(cat <<EOF\nhello ) world $HOME\nEOF\n)"'];
check(`第 26 条 heredoc 正文剔除后再判定:${hd26Ask.length + hd26RmOutside.length + hd26Extra.length} 条询问、${hd26No.length} 条不表态`, () => {
  const ask = { decision: 'ask', forcedConfirm: true, reason: m.HOOK_REASON_CONFIRM_DELETE };
  for (const c of [...hd26Ask, ...hd26RmOutside, ...hd26Extra]) {
    assert.equal(m.isHookConfirmCommand('Bash', B(c)), true, `执行前检查应拦:${JSON.stringify(c)}`);
    assert.deepEqual(m.nativeModeHookDecision({ mode: 'acceptEdits', toolName: 'Bash', toolInput: B(c) }), ask, `接受编辑档应 ask:${JSON.stringify(c)}`);
  }
  for (const c of [...hd26Ask, ...hd26Extra]) assert.equal(m.bashCommandUnclear(c), true, `应认不准:${JSON.stringify(c)}`);
  for (const c of hd26RmOutside) assert.equal(m.NATIVE_AUTO_DELETE.test(c), true, `heredoc 外的 rm 命中删除闭集:${JSON.stringify(c)}`);
  for (const c of hd26No) {
    const input = B(c);
    assert.equal(m.bashCommandUnclear(c), false, `不应认不准:${JSON.stringify(c)}`);
    assert.equal(m.isHookConfirmCommand('Bash', input), false, `执行前检查不应拦:${JSON.stringify(c)}`);
    assert.equal(m.nativeModeHookDecision({ mode: 'acceptEdits', toolName: 'Bash', toolInput: input }), null, `接受编辑档不表态:${JSON.stringify(c)}`);
    assert.equal(input.command, c, '剔除只用于判定,交给命令行的命令不变');
  }
  assert.equal(m.NATIVE_AUTO_DELETE.test(hd26No[0]), true, '剔除前,正文行首的 rm stale 会命中删除闭集');
  const big = "cat <<'EOF' > f\n" + 'x ) $(y) `z`\n'.repeat(4000) + 'EOF\nls'; // 约 5.2 万字节,低于 64 KB 上限
  const t0 = Date.now(); assert.equal(m.isHookConfirmCommand('Bash', B(big)), false); assert.ok(Date.now() - t0 < 500, '长 heredoc 应线性时间');
});

if (failed) { console.log(`check-r225-perm-shared: ${failed} 项失败`); process.exit(1); }
console.log('check-r225-perm-shared: 全部通过');
