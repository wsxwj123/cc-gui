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
  assert.equal(m.isNarrowConfirmCommand('Bash', B('ls '.repeat(30000))), true, '超过 16 KB');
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
  assert.equal(m.isDangerousCommand('Bash', B('ls '.repeat(30000))), true, '超过 16 KB 按危险');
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

// 安全审计致命 1:删除闭集正则的前缀里 sudo 的选项曾也吃单独的 --,「sudo --」有两种切法,认不出时回溯随组数翻倍。
const PREFIX_WORDS_FOR_PERF = ['X=1', 'env', 'sudo', 'sudo -n', 'sudo --preserve-env', 'exec', 'nohup', 'noglob', 'builtin', '--', 'command', 'command -p',
  'time', 'time -p', 'timeout 5', 'timeout -k 1 5', 'timeout -- 5', 'timeout --signal=TERM 5', 'nice', 'nice -n 1', 'nice -5', 'stdbuf', 'stdbuf -oL', 'stdbuf -o L'];
const FOUR_JUDGES = ['isConfirmCommand', 'isHookConfirmCommand', 'isNarrowConfirmCommand', 'isDangerousCommand'];
check('致命 1 性能:每个前缀词与 -- 组合重复 40 次(两种先后、两种包法),四个判定函数各 50 毫秒内返回', () => {
  const slow = [];
  for (const w of PREFIX_WORDS_FOR_PERF) {
    for (const unit of [`${w} -- `, `-- ${w} `]) {
      const body = unit.repeat(40);
      for (const s of [`(${body}x)`, `A="(${body}x)" rm e.txt`, `${body}x`]) {
        for (const f of FOUR_JUDGES) {
          const t0 = performance.now();
          m[f]('Bash', B(s));
          const ms = performance.now() - t0;
          if (ms >= 50) slow.push(`${f} ${Math.round(ms)}ms ${JSON.stringify(s.slice(0, 40))}`);
        }
      }
    }
  }
  assert.deepEqual(slow, []);
});
check('致命 1 审计原例(n = 34、40):四个判定函数各 50 毫秒内返回,结果不变(赋值之后的 rm 由命令词检查认出)', () => {
  for (const n of [34, 40]) {
    const s = `A="(${'sudo -- '.repeat(n)}x)" rm e.txt`;
    for (const f of FOUR_JUDGES) {
      const t0 = performance.now();
      const r = m[f]('Bash', B(s));
      assert.ok(performance.now() - t0 < 50, `${f} n=${n} 用时过长`);
      if (f !== 'isDangerousCommand' && f !== 'isConfirmCommand') assert.equal(r, true, `${f} n=${n}`);
    }
  }
});
check('致命 1 改写后 sudo 与 -- 的组合照旧命中删除闭集(-- 只换了一种切法)', () => {
  for (const c of ['sudo -- rm x', 'sudo -n -- rm x', 'sudo --preserve-env rm x', 'sudo -- -- rm x', '-- sudo -- rm x', 'sudo ---x rm y', 'env -- sudo -- rmdir d'])
    assert.equal(m.NATIVE_AUTO_DELETE.test(c), true, c);
  for (const c of ['sudo -- echo rm', 'sudo -- x rm'])
    assert.equal(m.NATIVE_AUTO_DELETE.test(c), false, c);
});

// 安全审计重要 1:unlink、find … -exec rm(各种写法)、coproc rm 并进删除闭集,窄判据与危险判断都认(执行前检查判据、卡片强制确认随之也认)。
const BS = String.fromCharCode(92);
const important1Yes = ['unlink e.txt', 'cd sub && unlink e.txt', '/bin/unlink e.txt', `${BS}unlink e.txt`, 'sudo unlink e.txt', 'X=1 unlink e.txt',
  `find . -name '*.tmp' -exec rm {} ${BS};`, 'find . -exec rm -- {} +', `find . -execdir rm {} ${BS};`, `find . -ok rm {} ${BS};`, `find d -okdir rmdir {} ${BS};`,
  `find . -exec /bin/rm {} ${BS};`, `find . -exec ${BS}rm {} ${BS};`, `find . -exec 'rm' {} ${BS};`, 'find . -exec "/bin/rm" {} +', `find . -exec sudo rm {} ${BS};`,
  `find . -exec unlink {} ${BS};`, `find . -EXEC RM {} ${BS};`, 'coproc rm e.txt', 'coproc unlink e.txt', 'coproc sudo rm e.txt', 'X=1 coproc rm e.txt',
  'true && coproc rm e.txt'];
const important1No = [`find . -name '*.js' -exec grep -l foo {} ${BS};`, `find . -exec echo rm {} ${BS};`, 'echo unlink e.txt', 'unlinked e.txt',
  'npm run unlink-all', 'git rm --cached e.txt', 'coproc cat e.txt', 'ls -l -exec'];
check('重要 1:unlink、find … -exec rm、coproc rm 四个判定函数都命中;相近的非删除写法不命中', () => {
  for (const c of important1Yes) {
    assert.equal(m.NATIVE_AUTO_DELETE.test(c), true, `删除闭集:${c}`);
    for (const f of FOUR_JUDGES) assert.equal(m[f]('Bash', B(c)), true, `${f}:${c}`);
  }
  for (const c of important1No) {
    assert.equal(m.NATIVE_AUTO_DELETE.test(c), false, `删除闭集不应命中:${c}`);
    for (const f of ['isNarrowConfirmCommand', 'isDangerousCommand', 'isHookConfirmCommand']) assert.equal(m[f]('Bash', B(c)), false, `${f}:${c}`);
  }
});
check("重要 1:coproc 之后的命令词照常按认不准查(coproc 'rm' e.txt 窄判据命中;危险判断只看闭集与清单,不命中)", () => {
  assert.equal(m.isNarrowConfirmCommand('Bash', B("coproc 'rm' e.txt")), true);
  assert.equal(m.isHookConfirmCommand('Bash', B("coproc 'rm' e.txt")), true);
  assert.equal(m.isDangerousCommand('Bash', B("coproc 'rm' e.txt")), false);
  assert.equal(m.bashCommandUnclear('A="x y" unlink e.txt'), true, '赋值带引号之后的 unlink 由命令词检查认出');
});
check('重要 1 性能:-exec 与 coproc 组合重复 40 次,四个判定函数各 50 毫秒内', () => {
  for (const unit of ['-exec -- ', 'coproc -- ', ' -exec sudo -- ', '-ok coproc ']) {
    for (const s of [`(${unit.repeat(40)}x)`, `find . ${unit.repeat(40)}x`]) {
      for (const f of FOUR_JUDGES) {
        const t0 = performance.now(); m[f]('Bash', B(s));
        assert.ok(performance.now() - t0 < 50, `${f} ${JSON.stringify(s.slice(0, 30))}`);
      }
    }
  }
});

// 安全复审重要 1:起点之后与前缀词之间只认空格与制表符;命令名前的路径分段;上限 16 KB。构造输入取上限长度(16384 字节,正好不超)。
const CAP = 16 * 1024;
const atCap = (unit, tail = 'x') => { const body = unit.repeat(Math.floor((CAP - tail.length) / unit.length)); return body + tail + ' '.repeat(CAP - body.length - tail.length); };
check('复审重要 1 上限:16384 字节照常判断,多一个字节按需要确认', () => {
  assert.equal(m.CONFIRM_COMMAND_MAX_BYTES, CAP);
  const ok = `echo ${'a'.repeat(CAP - 5)}`; assert.equal(ok.length, CAP);
  for (const f of FOUR_JUDGES) {
    assert.equal(m[f]('Bash', B(ok)), false, `${f} 上限以内照常判断`);
    assert.equal(m[f]('Bash', B(ok + 'a')), true, `${f} 超过上限`);
  }
});
check('复审重要 1 性能:换行串、换行与空格交替四个函数各 50 毫秒内;「(/」「A=( 」「A=; 」「;/」重复各 300 毫秒内(都取上限长度)', () => {
  const slow = [];
  const cases = [[atCap(NL), 50], [atCap(`${NL} `), 50], [atCap(`${NL};`), 50], [atCap(`${NL}\t`), 50], [atCap('(/', ''), 300], [atCap('(/', `${NL}rm e.txt`), 300],
    [atCap('A=( '), 300], [atCap('A=; '), 300], [atCap(';/'), 300]];
  for (const [s, limit] of cases) {
    assert.equal(new TextEncoder().encode(s).length, CAP, '构造长度应正好是上限');
    for (const f of FOUR_JUDGES) {
      const t0 = performance.now(); m[f]('Bash', B(s)); const ms = performance.now() - t0;
      if (ms >= limit) slow.push(`${f} ${Math.round(ms)}ms ${JSON.stringify(s.slice(0, 6))}`);
    }
  }
  assert.deepEqual(slow, []);
});
check('复审重要 1:反斜杠换行续行、换行之后的删除照旧认得出;换行不再把前缀词与下一行连成一条命令', () => {
  for (const c of [`sudo ${BS}${NL}rm e.txt`, `env ${BS}${NL}  rm e.txt`, `cd d && ${BS}${NL}rm e.txt`, `nohup ${BS}${NL}/bin/rm e.txt`, `X=1 ${BS}${NL}rm e.txt`,
    `ls${NL}rm e.txt`, `ls${NL}  ${NL}${NL}  rm e.txt`, `true &&${NL}  sudo rm e.txt`, `if true; then${NL}rm e.txt${NL}fi`, `(${NL}rm e.txt)`, `ls${NL}${BS}rm e.txt`])
    assert.equal(m.NATIVE_AUTO_DELETE.test(c), true, JSON.stringify(c));
  for (const c of [`sudo${NL}-n rm e.txt`, `echo x${NL}echo rm e.txt`]) assert.equal(m.NATIVE_AUTO_DELETE.test(c), false, JSON.stringify(c));
  for (const c of [`r${BS}${NL}m e.txt`, `timeout ${BS}${NL}5 rm e.txt`]) assert.equal(m.isNarrowConfirmCommand('Bash', B(c)), true, `命令词检查认出:${JSON.stringify(c)}`);
});
check('复审重要 1:命令名前的路径分段后照旧认得出(绝对、./、../、~/、双斜杠、带空格的引号路径之外)', () => {
  for (const c of ['/bin/rm e.txt', '/usr/local/bin/rm e.txt', './rm e.txt', '../bin/rm e.txt', '~/bin/rmdir d', '//bin//rm e.txt', `${BS}/bin/rm e.txt`, 'sudo /bin/rm e.txt'])
    assert.equal(m.NATIVE_AUTO_DELETE.test(c), true, c);
  for (const c of ['/bin/rmx e.txt', '/opt/rm-tool/run e.txt']) assert.equal(m.NATIVE_AUTO_DELETE.test(c), false, c);
});

if (failed) { console.log(`check-r241-perm-shared: ${failed} 项失败`); process.exit(1); }
console.log('check-r241-perm-shared: 全部通过');
