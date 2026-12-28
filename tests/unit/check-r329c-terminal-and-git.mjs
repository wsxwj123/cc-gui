#!/usr/bin/env node
// r329c 单测：内置终端输出清洗、凭据脱敏（含线性性能）、缓冲区折行提取、选区优先截断与自适应围栏格式化。
// Run: node tests/unit/check-r329c-terminal-and-git.mjs
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import {
  stripTerminalAnsi,
  redactTerminalSecrets,
  extractTerminalLines,
  extractTerminalContext,
  formatTerminalContextForPrompt,
  TERMINAL_TRUNCATE_NOTICE,
} from '../../client/src/utils/terminalContext.js';

let passed = 0;
let failed = 0;
const test = (name, fn) => {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}\n      ${String(err?.message || err).split('\n').join('\n      ')}`);
  }
};

console.log('r329c 终端上下文提取、脱敏与格式化');

test('stripTerminalAnsi: 剥离 CSI / OSC / ESC 与不可见控制字符，保留 \\n 与 \\t 并归一化 CRLF/CR', () => {
  const raw = [
    '\x1b]0;my-terminal-title\x07',
    '\x1b[1;32mPASS\x1b[0m\tunit test\r\n',
    '\x1b(B\x1b[2Kprogress\r100%\x00\x07\x08\x7f\n',
    '\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\',
  ].join('');
  assert.equal(stripTerminalAnsi(raw), 'PASS\tunit test\nprogress\n100%\nlink');
});

test('stripTerminalAnsi: 未闭合畸形序列与超长输入线性耗时', () => {
  const malformed = '\x1b]0;unterminated-osc\nkeep-next-line\n' + '\x1b[1;2;'.repeat(20_000) + '\nok';
  const t0 = performance.now();
  const out = stripTerminalAnsi(malformed);
  const elapsed = performance.now() - t0;
  assert.ok(out.includes('keep-next-line'), '未闭合 OSC 不得吞掉下一行');
  assert.ok(out.endsWith('\nok'), '未闭合 CSI 遇换行应安全停止，不吞掉下一行文本');
  assert.ok(elapsed < 200, `耗时过长: ${elapsed.toFixed(1)}ms`);
});

test('redactTerminalSecrets: 覆盖常见 API Key / GitHub / Google / Bearer / ENV / URL 凭据', () => {
  const sample = [
    'anthropic=sk-ant-api03-secretvalue1234567890',
    'openai=sk-proj1234567890abcdef1234',
    'gh1=ghp_1234567890abcdef1234567890',
    'gh2=ghs_abcdef1234567890abcdef',
    'google=AIzaSyA1234567890abcdefghijk',
    'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
    'export ANTHROPIC_API_KEY="my-ant-key"',
    "OPENAI_API_KEY='my-oai-key'",
    'GEMINI_API_KEY=gem_plain_secret',
    'DEEPSEEK_API_KEY=ds_plain_secret',
    'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    'PASSWORD=hunter2',
    'git clone https://alice:s3cr3tPass@github.com/org/repo.git',
    'safe_url=https://example.com:8080/api?email=dev@example.com',
    'NODE_ENV=production',
  ].join('\n');

  const out = redactTerminalSecrets(sample);
  for (const leaked of [
    'sk-ant-api03-secretvalue1234567890',
    'sk-proj1234567890abcdef1234',
    'ghp_1234567890abcdef1234567890',
    'ghs_abcdef1234567890abcdef',
    'AIzaSyA1234567890abcdefghijk',
    'eyJhbGciOiJIUzI1NiJ9.payload.sig',
    'my-ant-key',
    'my-oai-key',
    'gem_plain_secret',
    'ds_plain_secret',
    'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    'hunter2',
    'alice:s3cr3tPass',
    's3cr3tPass',
  ]) {
    assert.equal(out.includes(leaked), false, `凭据未脱敏: ${leaked}`);
  }
  assert.ok(out.includes('Authorization: Bearer [REDACTED]'));
  assert.ok(out.includes('export ANTHROPIC_API_KEY="[REDACTED]"'));
  assert.ok(out.includes("OPENAI_API_KEY='[REDACTED]'"));
  assert.ok(out.includes('PASSWORD=[REDACTED]'));
  assert.ok(out.includes('https://[REDACTED]@github.com/org/repo.git'));
  // 不误伤带端口的普通 URL 与普通环境变量
  assert.ok(out.includes('safe_url=https://example.com:8080/api?email=dev@example.com'));
  assert.ok(out.includes('NODE_ENV=production'));
});

test('redactTerminalSecrets: 超长病态输入保持线性性能无 ReDoS', () => {
  const payload = [
    'https://' + 'a'.repeat(50_000) + ':' + 'b'.repeat(50_000),
    'Bearer ' + 'x'.repeat(50_000),
    'A'.repeat(50_000) + '_API_KEY=value',
  ].join('\n');
  const t0 = performance.now();
  const out = redactTerminalSecrets(payload);
  const elapsed = performance.now() - t0;
  assert.ok(out.includes('Bearer [REDACTED]'));
  assert.ok(elapsed < 250, `脱敏耗时异常（疑似回溯）: ${elapsed.toFixed(1)}ms`);
});

test('extractTerminalLines: 拼接 isWrapped 折行并去除首尾全空行', () => {
  const rawRows = [
    { text: '   ', isWrapped: false },
    { text: 'first line', isWrapped: false },
    { text: 'long wrapped ', isWrapped: false },
    { text: 'continuation part   ', isWrapped: true },
    { text: '', isWrapped: false },
    { text: 'last non-empty   ', isWrapped: false },
    { text: '   ', isWrapped: false },
    { text: '', isWrapped: false },
  ];
  const fakeBuffer = {
    length: rawRows.length,
    getLine(idx) {
      const row = rawRows[idx];
      if (!row) return undefined;
      return {
        isWrapped: row.isWrapped,
        translateToString(trimRight) {
          return trimRight ? row.text.replace(/[ \t]+$/, '') : row.text;
        },
      };
    },
  };
  assert.deepEqual(extractTerminalLines(fakeBuffer, { maxLines: 10 }), [
    'first line',
    'long wrapped continuation part',
    '',
    'last non-empty',
  ]);
  assert.deepEqual(extractTerminalLines(fakeBuffer, { maxLines: 2 }), [
    'last non-empty',
  ]);
  assert.deepEqual(extractTerminalLines(null), []);
});

test('extractTerminalContext: 选区优先于最近输出；空白/纯 ANSI 选区回落最近输出', () => {
  const selRes = extractTerminalContext({
    selection: '\x1b[31mselected error sk-ant-api03-abcdef1234567890\x1b[0m',
    lines: ['recent line 1', 'recent line 2'],
  });
  assert.equal(selRes.source, 'selection');
  assert.equal(selRes.content, 'selected error [REDACTED]');
  assert.equal(selRes.truncated, false);

  const fallbackRes = extractTerminalContext({
    selection: '\x1b[0m   \n\t  ',
    lines: ['line 1', 'PASSWORD=topsecret', ''],
  });
  assert.equal(fallbackRes.source, 'recent');
  assert.equal(fallbackRes.content, 'line 1\nPASSWORD=[REDACTED]');
});

test('extractTerminalContext: 超长输出从尾部截断并附加首行提示且不超 maxChars', () => {
  const lines = Array.from({ length: 40 }, (_, i) => `row-${String(i).padStart(2, '0')}-payload-abcdef`);
  const res = extractTerminalContext({ lines, maxLines: 40, maxChars: 120 });
  assert.equal(res.source, 'recent');
  assert.equal(res.truncated, true);
  assert.ok(res.content.startsWith(`${TERMINAL_TRUNCATE_NOTICE}\n`));
  assert.ok(res.content.length <= 120, `截断后超长: ${res.content.length}`);
  assert.ok(res.content.endsWith('row-39-payload-abcdef'));
});

test('formatTerminalContextForPrompt: 标明来源/标签/目录并自适应反引号围栏防逃逸', () => {
  const withBackticks = 'echo "hello"\n```js\nconsole.log(1)\n```';
  const formatted = formatTerminalContextForPrompt({
    content: withBackticks,
    source: 'selection',
    tabLabel: 'SSH · prod',
    cwd: '/srv/app',
  });
  assert.ok(formatted.startsWith('[终端选中输出] SSH · prod (/srv/app)\n````text\n'));
  assert.ok(formatted.endsWith('\n````'));
  assert.ok(formatted.includes(withBackticks));

  const recentFormatted = formatTerminalContextForPrompt({
    content: 'plain output',
    source: 'recent',
    tabLabel: '终端 1',
  });
  assert.equal(recentFormatted, '[终端最近输出] 终端 1\n```text\nplain output\n```');
  assert.equal(formatTerminalContextForPrompt({ content: '   ' }), '');
});

console.log(failed ? `\n${passed} 通过，${failed} 失败` : `\n全部通过（${passed}/${passed}）`);
process.exit(failed ? 1 : 0);
