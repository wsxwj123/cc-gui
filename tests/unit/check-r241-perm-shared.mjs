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
  'time', 'time -p', 'timeout 5', 'timeout -k 1 5', 'timeout -- 5', 'timeout --signal=TERM 5', 'nice', 'nice -n 1', 'nice -5', 'stdbuf', 'stdbuf -oL', 'stdbuf -o L',
  // 安全复审重要 2 新增:带路径的前缀命令、env / exec 的选项、busybox、setsid、doas、caffeinate
  '/usr/bin/env', './nohup', '~/bin/sudo', '../sudo -n', 'env -i', 'env -', 'env -u X', 'env --unset=X', 'exec -a x', 'exec -cl', 'busybox', 'setsid', 'setsid -f',
  'setsid --wait', 'doas', 'doas -n', 'doas -u root', 'caffeinate', 'caffeinate -i', 'caffeinate -t 5'];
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
const important1No = ['echo unlink e.txt', 'unlinked e.txt', 'npm run unlink-all', 'git rm --cached e.txt', 'coproc cat e.txt', 'ls -l -exec'];
// r241 第三次安全复审:这两条原在 important1No 里。带 -exec 系参数的 find 一律算删除类(用户定「改用简单做法」,非删除的 find -exec
// 也要确认),改为四个判定函数都命中。
const important1NowFindExec = [`find . -name '*.js' -exec grep -l foo {} ${BS};`, `find . -exec echo rm {} ${BS};`];
check('重要 1:unlink、find … -exec rm、coproc rm 四个判定函数都命中;相近的非删除写法不命中', () => {
  for (const c of important1Yes) {
    // r241 第三次安全复审:find 的 -exec 系移出删除闭集正则(改由 bashFindExec 判),find 这几条不再断言正则,只看四个判定函数。
    if (!/^find /i.test(c)) assert.equal(m.NATIVE_AUTO_DELETE.test(c), true, `删除闭集:${c}`);
    for (const f of FOUR_JUDGES) assert.equal(m[f]('Bash', B(c)), true, `${f}:${c}`);
  }
  for (const c of important1No) {
    assert.equal(m.NATIVE_AUTO_DELETE.test(c), false, `删除闭集不应命中:${c}`);
    for (const f of ['isNarrowConfirmCommand', 'isDangerousCommand', 'isHookConfirmCommand']) assert.equal(m[f]('Bash', B(c)), false, `${f}:${c}`);
  }
  for (const c of important1NowFindExec) for (const f of FOUR_JUDGES) assert.equal(m[f]('Bash', B(c)), true, `第三次复审起命中 ${f}:${c}`);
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

// 安全复审重要 2 与建议 1:前缀命令按路径最后一段认;补 busybox、setsid、doas、caffeinate;find 的 -exec 系(可带引号、反斜杠)之后到 ; 或 + 为止
// 当一段简单命令检查;-exec 系只在命令位置上的 find 之后才算,引号里写的 -exec rm 不再算。
const SEMI = `${BS};`;
const REVIEW2_ALL_FOUR = [
  `find . -exec env -i rm {} ${SEMI}`, `find . -exec /usr/bin/env rm {} ${SEMI}`, `find . -exec sudo -u root rm {} ${SEMI}`, `find . '-exec' rm {} ${SEMI}`,
  `find . ${BS}-exec rm {} ${SEMI}`, `find . -exec nice -n 5 rm {} ${SEMI}`, `find . -exec 'rm' {} +`, `find . -execdir /bin/rm {} +`, `find . -okdir rmdir {} ${SEMI}`,
  `find . -name x ${BS}${NL}  -exec rm {} ${SEMI}`, `find . -exec echo {} ${SEMI} -exec rm {} ${SEMI}`, `find . -name 'a;b' -exec rm {} +`, `sudo /usr/bin/find . -exec rm {} +`,
  `cd d && find . -type f -exec unlink {} +`, 'env -i rm e.txt', '/usr/bin/env rm e.txt', '/usr/bin/nohup rm e.txt', '/usr/bin/command rm e.txt', './env rm e.txt',
  '~/bin/sudo rm e.txt', 'busybox rm e.txt', 'setsid rm e.txt', 'setsid -f rm e.txt', 'doas rm e.txt', 'doas -u root rm e.txt', 'caffeinate rm e.txt',
  'caffeinate -i -t 5 rm e.txt', 'exec -a x rm e.txt', 'env -u X rm e.txt'];
// 命令词认不清:弹卡、执行前检查、窄判据按认不清强制确认;危险判断只看正则,认不出(已知局限,与普通命令位置的 r''m 相同)
const REVIEW2_UNCLEAR = [`find . -exec r${BS}m {} ${SEMI}`, `find . -exec r''m {} ${SEMI}`, `find . -exec "r"m {} ${SEMI}`, `find . -exec $'rm' {} ${SEMI}`,
  `find . -exec "$X" {} ${SEMI}`, 'find . -exec `which rm` {} +', `find . -exec sudo -E rm {} ${SEMI}`, "r''m e.txt", "$'rm' e.txt"];
const REVIEW2_NO = ['git commit -m "fix -ok rm issue"', 'echo "see -exec rm docs"', 'grep -e "-execdir unlink" notes.md', 'find . -name x -print',
  'busybox ls',
  'doas -u root ls', 'setsid -f ls', 'caffeinate -t 5 ls', '/usr/bin/env ls', 'env -u rm ls'];
// r241 第三次安全复审:这三条原在 REVIEW2_NO 里。带 -exec 系参数的 find 一律算删除类(非删除的 find -exec 也要确认,是用户接受的代价),
// 改为四个判定函数都命中。
const REVIEW2_NO_NOW_YES = [`find . -exec ls {} ${SEMI}`, 'find . -exec grep -l rm {} +', `find . -exec env -i ls {} ${SEMI}`,
  // r241 第四次安全复审:判定不再分辨引号内外(删去所有引号后切词,主会话定),find 之后引号里只是提到的 -exec 也算命中(只会多问一次)。这条原在 REVIEW2_NO 里。
  'find . -name "x -exec rm" -print'];
check('复审重要 2:复审列的绕过样例四个判定函数都命中', () => {
  const miss = [];
  for (const c of REVIEW2_ALL_FOUR) for (const f of FOUR_JUDGES) if (m[f]('Bash', B(c)) !== true) miss.push(`${f}: ${c}`);
  assert.deepEqual(miss, []);
});
check('复审重要 2:find -exec 系之后的命令词认不清时,弹卡、执行前检查、窄判据按认不清强制确认', () => {
  const miss = [];
  for (const c of REVIEW2_UNCLEAR) for (const f of FOUR_JUDGES.filter((x) => x !== 'isDangerousCommand')) if (m[f]('Bash', B(c)) !== true) miss.push(`${f}: ${c}`);
  assert.deepEqual(miss, []);
});
check('复审建议 1:引号里写的 -exec rm、find 之外的 -exec、清楚的非删除命令,四个判定函数都不命中', () => {
  const hit = [];
  for (const c of REVIEW2_NO) for (const f of FOUR_JUDGES) if (m[f]('Bash', B(c)) !== false) hit.push(`${f}: ${c}`);
  assert.deepEqual(hit, []);
  const miss = [];
  for (const c of REVIEW2_NO_NOW_YES) for (const f of FOUR_JUDGES) if (m[f]('Bash', B(c)) !== true) miss.push(`${f}: ${c}`);
  assert.deepEqual(miss, [], '第三次复审起带 -exec 系参数的 find 一律命中');
});
check('复审重要 2 性能:find 分支与新增前缀命令的构造取上限长度,四个判定函数各 300 毫秒内', () => {
  const slow = [];
  for (const unit of ['! find ', 'do find ', '{find ', '{find -x ', 'find . -exec ', "{find '", `{find "${BS}`, `{find ${BS}`, '{sudo find ', '{/x/find ', 'env -u( ', 'doas -u( ', 'caffeinate -t( ']) {
    const s = atCap(unit);
    for (const f of FOUR_JUDGES) { const t0 = performance.now(); m[f]('Bash', B(s)); const ms = performance.now() - t0; if (ms >= 300) slow.push(`${f} ${Math.round(ms)}ms ${unit}`); }
  }
  assert.deepEqual(slow, []);
});

// 第三次安全复审(用户定「改用简单做法」):按 shell 规则切词,有一个词的最后一段路径是 find 或以 find 结尾、其后出现 -exec / -execdir /
// -ok / -okdir 之一,就算删除类,四个判定函数都用(非删除的 find -exec 也要确认,是用户接受的代价)。
const REVIEW3_YES = [
  `find . -exec env -u + r${BS}m {} ${SEMI}`, `find . -exec timeout -k + 5 r${BS}m {} ${SEMI}`, "gfind . -name '*.o' -exec rm {} +",
  "ionice -c3 find /var/log -name '*.gz' -exec rm {} +", 'flock /tmp/l find . -exec rm {} +', "find $(git rev-parse --show-toplevel) -name '*.orig' -exec rm {} +",
  'find `pwd` -exec rm {} +', `find . ${BS}${NL}-exec rm {} ${SEMI}`, `find . -exec grep x {} ${SEMI}`,
  // 其余写法:带路径、引号或反斜杠拆开的 find 与 -exec 系、$'…'、双引号里的命令替换、反引号、子 shell、大写、续行后缩进
  '/usr/bin/find . -okdir rmdir {} +', `f''ind . -ex"ec" rm {} +`, `fi${BS}nd . ${BS}-ok rm {} ${SEMI}`, "find . $'-exec' rm {} +", 'echo "$(find . -exec rm {} +)"',
  'x=`find . -execdir rm {} +`', '(cd d && find . -exec rm {} +)', 'FIND . -EXEC rm {} +', `find . -name x ${BS}${NL}  -exec rm {} ${SEMI}`,
  `find . -exec r''m {} ${SEMI}`, `find . -exec $'rm' {} ${SEMI}`];
const REVIEW3_NO = ['git commit -m "fix -ok rm issue"', 'echo "see -exec rm docs"', 'grep -e "-execdir unlink" notes.md', 'find . -name x -print', 'ls -exec',
  'echo -exec find'];
// r241 第四次安全复审:判定不再分辨引号内外(删去所有引号后切词,主会话定),find 之后引号里只是提到的 -exec 也算命中(只会多问一次)。
// 这三条原在 REVIEW3_NO 里,改为四个判定函数都命中。
const REVIEW3_NO_NOW_YES = ['find . -name "x -exec rm" -print', "git log --grep 'find -exec'", 'echo "find" "-exec rm"'];
check('第三次复审:带 -exec 系参数的 find(gfind、包装命令之后、命令替换、反引号、续行、混淆写法)四个判定函数都命中', () => {
  const miss = [];
  for (const c of REVIEW3_YES) for (const f of FOUR_JUDGES) if (m[f]('Bash', B(c)) !== true) miss.push(`${f}: ${c}`);
  assert.deepEqual(miss, []);
});
check('第三次复审:没有 find 的引号里的 -exec、find 之前的 -exec、没有 -exec 系的 find,四个判定函数都不命中(第四次复审起 find 之后引号里的 -exec 也命中)', () => {
  const hit = [];
  for (const c of REVIEW3_NO) for (const f of FOUR_JUDGES) if (m[f]('Bash', B(c)) !== false) hit.push(`${f}: ${c}`);
  assert.deepEqual(hit, []);
  const miss = [];
  for (const c of REVIEW3_NO_NOW_YES) for (const f of FOUR_JUDGES) if (m[f]('Bash', B(c)) !== true) miss.push(`${f}: ${c}`);
  assert.deepEqual(miss, [], '第四次复审起 find 之后引号里的 -exec 也命中');
});
check('第三次复审性能:审查的构造取上限长度(16384 字节),四个判定函数各 300 毫秒内,且都按删除类命中', () => {
  const fill = (head, unit, tail = '') => { const k = Math.floor((CAP - head.length - tail.length) / unit.length); const t = head + unit.repeat(k) + tail; return t + ' '.repeat(CAP - t.length); };
  const cases = [fill('find', ' -ok env -u{find -u'), fill('find', ' -exec env -u{find -u'), fill('find', ' -ok sudo -u{find -u'), fill('find', ' -exec sudo -u{find -u'),
    fill('mkdir -p a{find', ' -ok env -u{find -u', "; r''m e.txt"), fill('mkdir -p a{find', ' -exec sudo -u{find -u', "; r''m e.txt"),
    fill('', '"$(find '), fill('', '`find -exec '), fill('', '(find -ok '), fill('find', " '-exec' x"), fill('find', ` ${BS}${NL}-ok`)];
  const slow = []; const wrong = [];
  for (const s of cases) {
    assert.equal(new TextEncoder().encode(s).length, CAP, '构造长度应正好是上限');
    for (const f of FOUR_JUDGES) {
      const t0 = performance.now(); const r = m[f]('Bash', B(s)); const ms = performance.now() - t0;
      if (ms >= 300) slow.push(`${f} ${Math.round(ms)}ms ${JSON.stringify(s.slice(0, 24))}`);
      if (r !== true && !s.startsWith('"$(')) wrong.push(`${f} ${JSON.stringify(s.slice(0, 24))}`);
    }
  }
  assert.deepEqual(slow, []); assert.deepEqual(wrong, []);
});

// 第四次安全复审(主会话定):不配对引号,删去所有引号与反斜杠后按空白与 ; | & ( ) < > 切词;find(去 .exe)之后有 -exec 系或 -delete 即算。
// 裁判与审查列的回退样例(注释、heredoc 里落单的引号;bash -c、sh -c、eval、ssh、docker exec 引号里的命令串)四个判定函数都要命中。
const REVIEW4_YES = [
  `# it's${NL}find . -exec rm {} +`, `ls${NL}# don't forget${NL}find /tmp -name '*.o' -exec rm {} +`, `# "${NL}find . -exec rm {} +`, `echo hi # '${NL}find . -exec rm {} +`,
  `# it's old${NL}find . -exec rm {} +${NL}# don't touch`, `# don't keep temp files${NL}find . -name '*.tmp' -exec rm {} +`,
  `make clean  # don't ask${NL}find . -name '*.orig' -exec rm {} ${SEMI}`, `# 5" disks${NL}find . -exec rm {} +`, `cat <<EOF${NL}don't${NL}EOF${NL}find . -exec rm {} +`,
  `cat > NOTES.md <<'EOF'${NL}Don't commit build output${NL}EOF${NL}find . -name '*.tmp' -exec rm {} +`, `bash -c 'find . -name "*.tmp" -exec rm {} +'`,
  `sh -c "find . -name '*.tmp' -exec rm {} ${SEMI}"`, "eval 'find . -exec rm {} +'", "nohup sh -c 'find . -exec rm {} +' &",
  `timeout 60 bash -c 'cd build && find . -name "*.o" -exec rm {} +'`, "docker exec web sh -c 'cd /tmp && find . -exec rm {} +'",
  `ssh host 'cd /srv/app && find . -name "*.log" -exec rm {} +'`, "gfind . -name '*.o' -delete", `find . -name '*.o' ${BS}${NL}-delete`, '/usr/bin/find.exe . -exec rm {} +',
  `# keep 'a' and 'b'${NL}find . -exec rm {} +`, // 对照:注释里撇号成对
];
check('第四次复审:注释与 heredoc 里落单的引号、bash -c / sh -c / eval / ssh / docker exec 引号里的 find -exec、-delete、find.exe,四个判定函数都命中', () => {
  const miss = [];
  for (const c of [...REVIEW4_YES, ...REVIEW3_YES]) for (const f of FOUR_JUDGES) if (m[f]('Bash', B(c)) !== true) miss.push(`${f}: ${JSON.stringify(c)}`);
  for (const c of ['git commit -m "fix -ok rm issue"', 'echo "see -exec rm docs"', 'grep -e "-execdir unlink" notes.md'])
    for (const f of FOUR_JUDGES) if (m[f]('Bash', B(c)) !== false) miss.push(`不应命中 ${f}: ${c}`);
  assert.deepEqual(miss, []);
});
check('第四次复审性能:各构造取上限长度(16384 字节),四个判定函数各 300 毫秒内,且都按删除类命中', () => {
  const fill = (head, unit, tail = '') => { const k = Math.floor((CAP - head.length - tail.length) / unit.length); const t = head + unit.repeat(k) + tail; return t + ' '.repeat(CAP - t.length); };
  const tail = `${NL}find . -exec rm {} +`;
  const cases = [fill('', `# it's${NL}`, tail), fill('', "'", tail), fill('', '"', tail), fill('', `# "${NL}`, tail), fill('', `cat <<EOF${NL}don't${NL}EOF${NL}`, tail),
    fill('', "bash -c 'find -exec "), fill('', 'eval "find -ok '), fill('find', ' -delete'), fill('', '"$(find -exec '), fill('', '`find -exec '), fill('', `${BS}`, tail),
    fill('find', ' -ok env -u{find -u'), fill('mkdir -p a{find', ' -exec sudo -u{find -u', "; r''m e.txt")];
  const slow = []; const wrong = [];
  for (const s of cases) {
    assert.equal(new TextEncoder().encode(s).length, CAP, '构造长度应正好是上限');
    for (const f of FOUR_JUDGES) {
      const t0 = performance.now(); const r = m[f]('Bash', B(s)); const ms = performance.now() - t0;
      if (ms >= 300) slow.push(`${f} ${Math.round(ms)}ms ${JSON.stringify(s.slice(0, 24))}`);
      if (r !== true) wrong.push(`${f} ${JSON.stringify(s.slice(0, 24))}`);
    }
  }
  assert.deepEqual(slow, []); assert.deepEqual(wrong, []);
});

// R241-13(r241 第五次安全复审):词中间的反斜杠续行拆词、反引号紧贴、$( 前删 $——四个判定函数都认。
// 对照 .devflow/r241-sec5/cmp2.mjs 与 extra.txt(含 \\<换行> 对照),限量 25 条输入。
const BT13 = String.fromCharCode(96);
const CR13 = String.fromCharCode(13);
const R241_13_YES = [
  `find . -ex${BS}${NL}ec rm {} +`,
  `fi${BS}${NL}nd . -exec rm {} +`,
  `find . -o${BS}${NL}k rm {} ${SEMI}`,
  `find . -de${BS}${NL}lete`,
  `find . "-ex${BS}${NL}ec" rm {} +`,
  `eval 'find . -ex${BS}${NL}ec rm {} +'`,
  `find . ${BT13}:${BT13}-exec rm {} +`,
  `find${BT13}:${BT13} . -exec rm {} +`,
  `/usr/bin/find${BT13}true${BT13} . -exec rm {} +`,
  `find . -exec$(:) rm {} +`,
];
const R241_13_KEEP = [
  `find . ${BS}${BS}${NL}-exec rm {} +`,
  `# note${BS}${NL}find . -exec rm {} +`,
  `find . -ex${BT13}${BT13}ec rm {} +`,
  `find . -exec rm {} +${BT13}`,
  `find . -exec rm {} +${BS}`,
];
const R241_13_NO = [
  `echo -ex${BS}${NL}ec rm {} +`,
  `ls -de${BS}${NL}lete`,
  `find . -n${BS}${NL}ame x -print`,
  `find . x${BT13}${BT13}y -print`,
  `find . -de${BS}${NL}mo`,
  `find${BS}${NL}. -exec rm {} +`,
  `find${BS}${NL}-exec rm {} +`,
  '',
  `find .${BS}${NL}`,
  `find . -ex${BS}${CR13}${NL}ec rm {} +`,
];
check('R241-13:词中间续行拆词、反引号紧贴、$( 前删 $ 四个判定函数都命中;双反斜杠接续行、注释续行、旧反引号删法、尾随反引号/反斜杠保持命中;非删除写法与续行粘连后不成 find/-exec 的不命中', () => {
  const miss = [];
  for (const c of [...R241_13_YES, ...R241_13_KEEP]) for (const f of FOUR_JUDGES) if (m[f]('Bash', B(c)) !== true) miss.push(`${f}: ${JSON.stringify(c)}`);
  for (const c of R241_13_NO) for (const f of FOUR_JUDGES) if (m[f]('Bash', B(c)) !== false) miss.push(`不应命中 ${f}: ${JSON.stringify(c)}`);
  assert.deepEqual(miss, []);
});
check('R241-13 性能:16KB 续行密集与反引号密集构造,四个判定函数各 300 毫秒内,且都按删除类命中', () => {
  const enc = new TextEncoder();
  const fill = (unit, tail) => {
    const unitBytes = enc.encode(unit).length;
    const k = Math.floor((CAP - enc.encode(tail).length) / unitBytes);
    let s = unit.repeat(k) + tail;
    s += ' '.repeat(CAP - enc.encode(s).length);
    assert.equal(enc.encode(s).length, CAP, '构造长度应正好是上限');
    return s;
  };
  const cases = [fill(`x${BS}${NL}`, ' find . -exec rm {} +'), fill(`${BT13}:`, ' find . -exec rm {} +')];
  const slow = []; const wrong = [];
  for (const s of cases) {
    for (const f of FOUR_JUDGES) {
      const t0 = performance.now(); const r = m[f]('Bash', B(s)); const ms = performance.now() - t0;
      if (ms >= 300) slow.push(`${f} ${Math.round(ms)}ms ${JSON.stringify(s.slice(0, 24))}`);
      if (r !== true) wrong.push(`${f} ${JSON.stringify(s.slice(0, 24))}`);
    }
  }
  assert.deepEqual(slow, []); assert.deepEqual(wrong, []);
});

if (failed) { console.log(`check-r241-perm-shared: ${failed} 项失败`); process.exit(1); }
console.log('check-r241-perm-shared: 全部通过');
