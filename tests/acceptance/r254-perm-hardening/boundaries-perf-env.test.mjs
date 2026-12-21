import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import {
  psCommandUnclear,
  bashCommandUnclear,
  isHookConfirmCommand,
  isConfirmCommand,
  isNarrowConfirmCommand,
  isDangerousCommand,
  nativeModeHookDecision,
  CONFIRM_COMMAND_MAX_BYTES,
} from '../../../server/utils/perm-shared.js';

const MODULE_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../server/utils/perm-shared.js'
);

const F4 = [
  ['isHookConfirmCommand', isHookConfirmCommand],
  ['isConfirmCommand', isConfirmCommand],
  ['isNarrowConfirmCommand', isNarrowConfirmCommand],
  ['isDangerousCommand', isDangerousCommand],
];

function assertF4(toolName, input, expectedF4, label) {
  F4.forEach(([name, fn], idx) => {
    assert.strictEqual(
      fn(toolName, input),
      expectedF4[idx],
      `${name}(${toolName}, ${label}) 应为 ${expectedF4[idx]}`
    );
  });
}

function buildExactBytes16K(builder) {
  const cmd = builder(CONFIRM_COMMAND_MAX_BYTES);
  assert.strictEqual(
    Buffer.byteLength(cmd, 'utf8'),
    CONFIRM_COMMAND_MAX_BYTES,
    `构造命令 UTF-8 字节长度应严格等于 ${CONFIRM_COMMAND_MAX_BYTES}`
  );
  return cmd;
}

function stripJsComments(source) {
  let out = '';
  let i = 0;
  let state = 'code'; // code | single | double | template | lineComment | blockComment
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (state === 'lineComment') {
      if (ch === '\n') {
        out += '\n';
        state = 'code';
      }
      i += 1;
      continue;
    }
    if (state === 'blockComment') {
      if (ch === '*' && next === '/') {
        out += ' ';
        i += 2;
        state = 'code';
      } else {
        if (ch === '\n') out += '\n';
        i += 1;
      }
      continue;
    }
    if (state === 'single' || state === 'double' || state === 'template') {
      out += ch;
      if (ch === '\\' && i + 1 < source.length) {
        out += next;
        i += 2;
        continue;
      }
      if (
        (state === 'single' && ch === "'") ||
        (state === 'double' && ch === '"') ||
        (state === 'template' && ch === '`')
      ) {
        state = 'code';
      }
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      state = 'lineComment';
      i += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      state = 'blockComment';
      i += 2;
      continue;
    }
    if (ch === "'") state = 'single';
    else if (ch === '"') state = 'double';
    else if (ch === '`') state = 'template';
    out += ch;
    i += 1;
  }
  return out;
}

test('T23 形态未知、超限（UTF-8 字节）与非命令工具边界契约', () => {
  assert.strictEqual(CONFIRM_COMMAND_MAX_BYTES, 16384);

  const invalidInputs = [
    ['{}', {}],
    ['{ command: 123 }', { command: 123 }],
    ['null', null],
    ['undefined', undefined],
  ];

  const exactMaxCmd = 'echo ' + 'a'.repeat(CONFIRM_COMMAND_MAX_BYTES - 5);
  const overByOneAscii = 'echo ' + 'a'.repeat(CONFIRM_COMMAND_MAX_BYTES - 4);
  // 5 + 5460 * 3 = 16385 UTF-8 字节，但 JS 字符长度仅 5465
  const overByUtf8Bytes = 'echo ' + '中'.repeat(5460);
  assert.strictEqual(Buffer.byteLength(exactMaxCmd, 'utf8'), 16384);
  assert.strictEqual(Buffer.byteLength(overByOneAscii, 'utf8'), 16385);
  assert.strictEqual(Buffer.byteLength(overByUtf8Bytes, 'utf8'), 16385);
  assert.ok(overByUtf8Bytes.length < 16384);

  for (const toolName of ['Bash', 'PowerShell']) {
    for (const [label, input] of invalidInputs) {
      assertF4(toolName, input, [true, true, true, true], label);
    }
    assertF4(toolName, { command: exactMaxCmd }, [false, false, false, false], '16384B ASCII');
    assertF4(toolName, { command: overByOneAscii }, [true, true, true, true], '16385B ASCII');
    assertF4(toolName, { command: overByUtf8Bytes }, [true, true, true, true], '16385B UTF-8');
  }

  for (const bad of [123, null, undefined, {}]) {
    assert.strictEqual(psCommandUnclear(bad), true, `psCommandUnclear(${JSON.stringify(bad)}) 应为 true`);
    assert.strictEqual(bashCommandUnclear(bad), true, `bashCommandUnclear(${JSON.stringify(bad)}) 应为 true`);
  }

  for (const nonCmdTool of ['Write', 'Edit', 'Read']) {
    assertF4(
      nonCmdTool,
      { command: 'bash -c "r\\m a"' },
      [false, false, false, false],
      'bash -c in non-command tool'
    );
  }
});

test('T24 5 类恰好 16384 UTF-8 字节恶意构造命令的性能预算（单次 < 300ms 且判定准确）', () => {
  const cases = [
    {
      name: '① 密集续行 find -exec',
      cmd: buildExactBytes16K((max) => {
        const prefix = 'find . -exec$';
        const suffix = '(:) rm {} +';
        const rem = max - prefix.length - suffix.length;
        const body = '\\\n'.repeat(Math.floor(rem / 2));
        const pad = ' '.repeat(rem - body.length);
        return prefix + body + suffix + pad;
      }),
      expected: [true, true, true, true],
    },
    {
      name: '② 密集未闭合 $(',
      cmd: buildExactBytes16K((max) => {
        const prefix = 'find . ';
        const rem = max - prefix.length;
        const body = '$('.repeat(Math.floor(rem / 2));
        const pad = ' '.repeat(rem - body.length);
        return prefix + body + pad;
      }),
      expected: [true, true, true, false],
    },
    {
      name: '③ 密集 $(:) 拆分 find -exec',
      cmd: buildExactBytes16K((max) => {
        const prefix = 'find . -ex';
        const suffix = 'ec rm {} +';
        const rem = max - prefix.length - suffix.length;
        const unit = '$(:)';
        const body = unit.repeat(Math.floor(rem / unit.length));
        const pad = ' '.repeat(rem - body.length);
        return prefix + body + suffix + pad;
      }),
      expected: [true, true, true, true],
    },
    {
      name: '④ 密集反引号 `:` 后接 find -ex`:`ec',
      cmd: buildExactBytes16K((max) => {
        const suffix = ' find . -ex`:`ec rm {} +';
        const rem = max - suffix.length;
        const unit = '`:`';
        const body = unit.repeat(Math.floor(rem / unit.length));
        const pad = ' '.repeat(rem - body.length);
        return body + pad + suffix;
      }),
      expected: [true, true, true, true],
    },
    {
      name: '⑤ 密集未闭合递增编号 cat <<A1',
      cmd: buildExactBytes16K((max) => {
        const chunks = [];
        let len = 0;
        let idx = 1;
        while (true) {
          const line = `cat <<A${idx}\n`;
          if (len + line.length > max) break;
          chunks.push(line);
          len += line.length;
          idx += 1;
        }
        return chunks.join('') + ' '.repeat(max - len);
      }),
      expected: [true, true, true, false],
    },
  ];

  for (const item of cases) {
    F4.forEach(([fnName, fn], idx) => {
      const start = performance.now();
      const result = fn('Bash', { command: item.cmd });
      const elapsedMs = performance.now() - start;
      assert.strictEqual(
        result,
        item.expected[idx],
        `${item.name}: ${fnName} 应返回 ${item.expected[idx]}`
      );
      assert.ok(
        elapsedMs < 300,
        `${item.name}: ${fnName} 耗时 ${elapsedMs.toFixed(2)}ms 超过 300ms 预算`
      );
    });
  }
});

test('T25 零副作用不可变性、零 Node 依赖与无正则后行断言运行环境契约', () => {
  // 1. 不可变性：冻结入参对象与深比较均不得被修改
  const frozenSamples = [
    ['PowerShell', Object.freeze({ command: 'bash -c "r\\m a.txt"' })],
    ['PowerShell', Object.freeze({ command: 'Get-ChildItem' })],
    ['Bash', Object.freeze({ command: 'find . -ex$(true)ec rm {} +' })],
    ['Bash', Object.freeze({ command: 'find . -name "$(date +%F).log"' })],
  ];
  for (const [toolName, frozenInput] of frozenSamples) {
    const before = JSON.stringify(frozenInput);
    for (const [, fn] of F4) {
      fn(toolName, frozenInput);
    }
    isDangerousCommand(toolName, frozenInput, { original: true });
    if (toolName === 'PowerShell') {
      nativeModeHookDecision({ mode: 'acceptEdits', toolName, toolInput: frozenInput });
    }
    assert.strictEqual(JSON.stringify(frozenInput), before, '判定函数不得修改入参对象');
  }

  // 2. 静态运行环境契约：无 import/require 且无正则后行断言 (?<= / (?<!
  const rawSource = fs.readFileSync(MODULE_PATH, 'utf8');
  const codeOnly = stripJsComments(rawSource);
  assert.strictEqual(
    /(?:^|[;\n])\s*import(?:\s+[\w*{'"`]|\s*\()/.test(codeOnly),
    false,
    'perm-shared.js 不得包含静态或动态 import'
  );
  assert.strictEqual(
    /\brequire\s*\(/.test(codeOnly),
    false,
    'perm-shared.js 不得包含 require()'
  );
  assert.strictEqual(
    /\(\?<[=!]/.test(codeOnly),
    false,
    'perm-shared.js 不得包含正则后行断言 (?<= 或 (?<!'
  );

  // 3. 无 Node 全局依赖运行时沙盒验证（仅提供纯 JS 与浏览器标准 TextEncoder）
  const transformed = rawSource
    .replace(/^\s*export\s+(?=(?:const|let|var|function|class)\b)/gm, '')
    .replace(/^\s*export\s*\{[^}]*\}\s*;?/gm, '');
  const sandbox = vm.createContext({ TextEncoder });
  const exported = vm.runInContext(
    `"use strict";\n${transformed}\n({ psCommandUnclear, bashCommandUnclear, isHookConfirmCommand, isConfirmCommand, isNarrowConfirmCommand, isDangerousCommand, nativeModeHookDecision, CONFIRM_COMMAND_MAX_BYTES });`,
    sandbox,
    { filename: 'perm-shared.browser-sandbox.js' }
  );
  assert.strictEqual(exported.CONFIRM_COMMAND_MAX_BYTES, 16384);
  assert.strictEqual(exported.psCommandUnclear('Get-ChildItem'), false);
  assert.strictEqual(exported.bashCommandUnclear('echo ok'), false);
  assert.strictEqual(exported.isDangerousCommand('Bash', { command: 'rm -rf /tmp/x' }), true);
});
