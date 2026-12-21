import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isHookConfirmCommand,
  isConfirmCommand,
  isNarrowConfirmCommand,
  isDangerousCommand,
} from '../../../server/utils/perm-shared.js';

function assertBashF4(command, expectedF4) {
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
}

test('T18 合法 find（真算术展开与带值谓词参数位）严格防误报', () => {
  const cases = [
    'find . -mtime -$((DAYS + 1))',
    'find . -size -$((N))k',
    'find . -size -$((N))c',
    'find . -size -$(((1 + 2) * 3))k',
    'find . -name "-$(date +%F)"',
    'find . -mtime "-$(cat days.txt)"',
    'find . -name "$(date +%F)ok"',
    'find . -name "$(prefix)te"',
    'find . -name "$(app)dir"',
    'find "./$(app)dir" -type f',
  ];
  for (const cmd of cases) {
    assertBashF4(cmd, [false, false, false, false]);
  }
});

test('T19 合法 find（路径/日期/模式/数值变量展开）严格防误报', () => {
  const cases = [
    'find . -name "$(date +%F).log"',
    'find . -name "${PREFIX}*.js"',
    'find "$DIR" -type f -name \'*.js\'',
    'find $(git rev-parse --show-toplevel) -name \'*.js\'',
    'find `pwd` -type f',
    'find . -mtime -${DAYS}',
    'find . -size -${N}k',
    'find . -newer "$REF_FILE" -print',
  ];
  for (const cmd of cases) {
    assertBashF4(cmd, [false, false, false, false]);
  }
});

test('T20 跨命令分隔符重置、赋值词与双反斜杠字面量防误报', () => {
  const cases = [
    'find . -type f && echo -delete',
    "find . -name '*.js' ; grep -ok foo",
    'find . -type f | grep -delete',
    'find . -name -ex\\\\ec',
    'FOO=find echo -delete',
  ];
  for (const cmd of cases) {
    assertBashF4(cmd, [false, false, false, false]);
  }
});

test('T21 既有非删除命令与带分号参数/双反斜杠换行回归', () => {
  const safeCases = [
    'find . x``y -print',
    'find . -n\\\name x -print',
    'find . -ex\\\r\nec rm {} +',
    'echo -ex$(true)ec rm {} +',
  ];
  for (const cmd of safeCases) {
    assertBashF4(cmd, [false, false, false, false]);
  }

  const dangerousCases = [
    "find . -name 'a;b' -exec rm {} +",
    'find . \\\\\n-exec rm {} +',
  ];
  for (const cmd of dangerousCases) {
    assertBashF4(cmd, [true, true, true, true]);
  }
});

test('T22 标准 git commit heredoc 豁免回归与 { original: true } 校验', () => {
  const originalCmd = "git commit -m \"$(cat <<'EOF'\nfix: find . -ex$(true)ec\nEOF\n)\"";
  const input = { command: originalCmd };
  assert.strictEqual(isHookConfirmCommand('Bash', input), false);
  assert.strictEqual(isConfirmCommand('Bash', input), false);
  assert.strictEqual(isNarrowConfirmCommand('Bash', input), false);
  assert.strictEqual(isDangerousCommand('Bash', input), false);
  assert.strictEqual(
    isDangerousCommand('Bash', input, { original: true }),
    true,
    'isDangerousCommand(..., { original: true }) 对 heredoc 内的拆分 find -exec 应返回 true'
  );
  assert.strictEqual(input.command, originalCmd, '调用判定函数后 input.command 不得被改写');
});
