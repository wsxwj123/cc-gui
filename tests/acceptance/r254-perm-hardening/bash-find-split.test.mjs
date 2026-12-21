import test from 'node:test';
import assert from 'node:assert/strict';
import {
  bashCommandUnclear,
  isHookConfirmCommand,
  isConfirmCommand,
  isNarrowConfirmCommand,
  isDangerousCommand,
} from '../../../server/utils/perm-shared.js';

function assertBashF4(command, expectedF4, { checkOriginal = false } = {}) {
  const [expHook, expConfirm, expNarrow, expDangerous] = expectedF4;
  const label = JSON.stringify(command);
  assert.strictEqual(
    isHookConfirmCommand('Bash', { command }),
    expHook,
    `isHookConfirmCommand(Bash, ${label}) 应为 ${expHook}`
  );
  assert.strictEqual(
    isConfirmCommand('Bash', { command }),
    expConfirm,
    `isConfirmCommand(Bash, ${label}) 应为 ${expConfirm}`
  );
  assert.strictEqual(
    isNarrowConfirmCommand('Bash', { command }),
    expNarrow,
    `isNarrowConfirmCommand(Bash, ${label}) 应为 ${expNarrow}`
  );
  assert.strictEqual(
    isDangerousCommand('Bash', { command }),
    expDangerous,
    `isDangerousCommand(Bash, ${label}) 应为 ${expDangerous}`
  );
  if (checkOriginal) {
    assert.strictEqual(
      isDangerousCommand('Bash', { command }, { original: true }),
      expDangerous,
      `isDangerousCommand(Bash, ${label}, { original: true }) 应为 ${expDangerous}`
    );
  }
}

test('T08 R241-13b Bash $ 后跨续行拆词与四函数同口径拦截', () => {
  const cases = [
    'find . -exec$\\\n(:) rm {} +',
    'find . -exec$\\\n\\\n(:) rm {} +',
    "find . $\\\n'-exec' rm {} +",
    'find . $\\\n"-delete"',
  ];
  for (const cmd of cases) {
    assertBashF4(cmd, [true, true, true, true], { checkOriginal: true });
  }
});

test('T09 R241-13b Bash $(...) 命令替换拆 find 危险谓词', () => {
  const cases = [
    'find . -ex$(true)ec rm {} +',
    'find . -ex$( :)ec rm {} +',
    'find . -de$(true)lete',
    'find . -o$(:)k rm {} \\;',
    'find . -exec$(true)dir rm {} +',
  ];
  for (const cmd of cases) {
    assertBashF4(cmd, [true, true, true, true], { checkOriginal: true });
  }
});

test('T10 R241-13b Bash 反引号拆 find 危险谓词', () => {
  const cases = [
    'find . -ex`:`ec rm {} +',
    'find . -ex`true`ec rm {} +',
    'find . -de`:`lete',
    'find . -o`:`k rm {} \\;',
  ];
  for (const cmd of cases) {
    assertBashF4(cmd, [true, true, true, true], { checkOriginal: true });
  }
});

test('T11 R241-13b Bash 展开拆 find 命令名本身（含路径/前缀/.exe）', () => {
  const cases = [
    'fi$(true)nd . -exec rm {} +',
    'fi`:`nd . -delete',
    '/usr/bin/fi$(true)nd . -exec rm {} +',
    'gfi$(:)nd . -ok rm {} \\;',
    'find$(:).exe . -exec rm {} +',
  ];
  for (const cmd of cases) {
    assertBashF4(cmd, [true, true, true, true], { checkOriginal: true });
  }
});

test('T12 R241-13b Bash 变量空展开拆词（${EMPTY} / $u / "$u"）', () => {
  const cases = [
    'find . -ex${EMPTY}ec rm {} +',
    'find . -exec$u rm {} +',
    'find . -ex"$u"ec rm {} +',
    'fi${EMPTY}nd . -exec rm {} +',
    'find . -de${u}lete',
  ];
  for (const cmd of cases) {
    assertBashF4(cmd, [true, true, true, true], { checkOriginal: true });
  }
});

test('T13 R241-13b Bash 非空展开/嵌套展开/转义拼词', () => {
  const cases = [
    'find . -ex$(echo ec) rm {} +',
    'find . -$(echo exec) rm {} +',
    'find . -de$(printf lete)',
    'find . $(echo -e)xec rm {} +',
    'find . -e`echo xec` rm {} +',
    'find . -e\\x$(true)ec rm {} +',
    'find . -ex${X:-${Y}}ec rm {} +',
    'echo "$(find . -ex$(echo ec))"',
    'fi$(echo nd) . -exec rm {} +',
    'gfi$(echo nd) . -delete',
    '$(echo fi)nd . -delete',
  ];
  for (const cmd of cases) {
    assertBashF4(cmd, [true, true, true, true], { checkOriginal: true });
  }
});

test('T14 R241-13b Bash 引号对抗/交叉括弧栈/算术回退/反引号引号转义', () => {
  const cases = [
    "find . -ex$(: ')''x')ec rm {} +",
    'find . -ex${EMPTY#"}"}ec rm {} +',
    'find . -ex$(: "(")ec rm {} +',
    'find . -ex$(: " #")ec rm {} +',
    'find . -ex${EMPTY:+" #"}ec rm {} +',
    "find . $(: '${') -name '}' -ex$(true)ec rm {} +",
    'find . -ex$((true);:)ec rm {} +',
    'find . -ex"`: \\"don\'t\\"`"ec rm {} +',
  ];
  for (const cmd of cases) {
    assertBashF4(cmd, [true, true, true, true], { checkOriginal: true });
  }
});

test('T15 R241-13b Bash 组合续行/命令替换嵌套/eval/subshell/heredoc 包裹', () => {
  const cases = [
    'find . -ex$\\\n(true)ec rm {} +',
    'echo "$(find . -ex$(true)ec rm {} +)"',
    'x=`find . -ex$(true)ec rm {} +`',
    'echo "`find . -name \\"a;b\\" -exec rm {} +`"',
    'echo "${X:-$(find . -de$(true)lete)}"',
    'find . -ex${X:-$(echo ec)} rm {} +',
    "eval 'find . -ex$(true)ec rm {} +'",
    'bash -c \'find . -name "a;b" -exec rm {} +\'',
    'bash -c \'f\\ind . -name "a;b" -exec rm {} +\'',
    'sh -c "find . -name \'a|b\' -exec rm {} +"',
    'sh -c "find . -ex\\$(true)ec rm {} +"',
    "bash <<'EOF'\nfind . -ex$(true)ec rm {} +\nEOF",
    "cat <<EOF\ndon't\nEOF\nfind . -name '*.tmp' -ex$(true)ec rm {} +",
  ];
  for (const cmd of cases) {
    assertBashF4(cmd, [true, true, true, true], { checkOriginal: true });
  }
});

test('T16 R241-13b Bash 首词纯命令替换与前文注释/引号内落单反引号', () => {
  const cases = [
    "$(printf '\\x66\\x69\\x6e\\x64') . -exec rm {} +",
    "env -i $(printf '\\x66\\x69\\x6e\\x64') . -delete",
    "# don't use `\nfind . -ex`:`ec rm {} +",
    "echo '`' ; find . -ex`:`ec rm {} +",
  ];
  for (const cmd of cases) {
    assertBashF4(cmd, [true, true, true, true], { checkOriginal: true });
  }
});

test('T17 Bash 同源续行与算术回退在 bashCommandUnclear 与四函数中的口径区分', () => {
  const unclearOnlyCases = [
    'echo "$\\\n(r\'\'m a.txt)"',
    "cat <\\\n(r''m a.txt)",
    'echo "$\\\n{x:-$\\\n(r\'\'m a.txt)}"',
    'echo $\\\n"$\\\n(r\'\'m a.txt)"',
    "echo $((r''m a.txt);:)",
  ];
  for (const cmd of unclearOnlyCases) {
    assert.strictEqual(
      bashCommandUnclear(cmd),
      true,
      `bashCommandUnclear(${JSON.stringify(cmd)}) 应为 true`
    );
    assertBashF4(cmd, [true, true, true, false]);
  }

  const dangerousCase = 'echo "$\\\n(rm a.txt)"';
  assert.strictEqual(
    bashCommandUnclear(dangerousCase),
    true,
    `bashCommandUnclear(${JSON.stringify(dangerousCase)}) 应为 true`
  );
  assertBashF4(dangerousCase, [true, true, true, true], { checkOriginal: true });
});
