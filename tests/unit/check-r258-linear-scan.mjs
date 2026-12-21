#!/usr/bin/env node
// r258 (R242-1) 锁定测试:
// 1. client/src/components/AgentsPanel.jsx 的 parseModelValue 改为线性扫描,无 /^model:\s*(.*)$/ 平方级回溯正则,
//    80,000 空白 + \r / U+2028 长行线性 < 30ms;
// 2. server/utils/plugin-list.js 的 parsePluginList 改为线性扫描,无 :\s*(.*)$ 平方级回溯正则,
//    80,000 空白 + \r / U+2028 长行线性 < 30ms 且正常解析不变;
// 3. tests/unit/check-r242-line-separators.mjs 移除顶层 win32 整份退出,仅在分叉段 ③ 跳过 win32。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { parsePluginList } from '../../server/utils/plugin-list.js';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);

// ── 1. AgentsPanel.jsx parseModelValue 线性扫描与防回溯 ────────────────────────
{
  const src = readFileSync(join(REPO, 'client/src/components/AgentsPanel.jsx'), 'utf8');
  assert.ok(!src.includes('/^model:\\s*(.*)$/'), 'R242-1: AgentsPanel.jsx 不得保留 /^model:\\s*(.*)$/ 平方级回溯正则');
  const m = src.match(/function parseModelValue\s*\(content\)\s*\{[\s\S]*?\n\}/);
  assert.ok(m, 'R242-1: 能定位 parseModelValue 函数定义');
  assert.ok(!/\\s\*\(\.\*\)\$/.test(m[0]), 'R242-1: parseModelValue 内不得含 \\s*(.*)$ 回溯正则');

  // 动态求值纯函数 parseModelValue(无外部依赖)做行为 + 性能压测
  const parseModelValue = new Function(`${m[0]}; return parseModelValue;`)();
  assert.equal(parseModelValue('no frontmatter'), null);
  assert.equal(parseModelValue('---\nname: a\n---'), '');
  assert.equal(parseModelValue('---\nmodel: claude-sonnet-4-6\n---'), 'claude-sonnet-4-6');
  assert.equal(parseModelValue('---\nmodel:   opus  \n---'), 'opus');
  assert.equal(parseModelValue('---\nmodel:\n---'), '');
  assert.equal(parseModelValue('---\nname: a\nmodel: haiku\n---\nbody'), 'haiku');
  assert.equal(parseModelValue('---\nmodel: foo\r\n---'), 'foo');
  // 80,000 空白 + 行分隔符不触发平方级回溯
  for (const sep of ['\r', LS, PS]) {
    const evil = `---\nmodel:${' '.repeat(80_000)}${sep}x\n---`;
    const t0 = performance.now();
    const got = parseModelValue(evil);
    const ms = performance.now() - t0;
    assert.ok(ms < 30, `R242-1: parseModelValue 对 80k 空白+${JSON.stringify(sep)} 耗时 ${ms.toFixed(1)}ms >= 30ms`);
    assert.equal(typeof got, 'string');
  }
}

// ── 2. plugin-list.js parsePluginList 线性扫描与防回溯 ─────────────────────────
{
  const src = readFileSync(join(REPO, 'server/utils/plugin-list.js'), 'utf8');
  assert.ok(!/\\s\*\(\.\*\)\$/.test(src), 'R242-1: plugin-list.js 不得保留 \\s*(.*)$ 平方级回溯正则');

  const normal = `  ❯ pua@pua-skills\n    Version: 2.0.0\n    Status: ✔ enabled\nSynced from claude.ai:\n  ❯ design@synced\n    Version: 1.2.0\n    Path: /tmp/design\n    Status: ✔ loaded\n`;
  assert.deepEqual(parsePluginList(normal), {
    installed: { pua: true },
    synced: [{ name: 'design@synced', version: '1.2.0', path: '/tmp/design', enabled: true, status: '✔ loaded' }],
  });

  // 80,000 空白 + U+2028/U+2029/\r 恶意字段行线性解析
  for (const sep of ['\r', LS, PS]) {
    const evil = `Synced from claude.ai:\n  ❯ slow@synced\n    Version:${' '.repeat(80_000)}${sep}1.0\n    Path:${' '.repeat(80_000)}${sep}/p\n    Status:${' '.repeat(80_000)}${sep}✔ enabled\n`;
    const t0 = performance.now();
    const res = parsePluginList(evil);
    const ms = performance.now() - t0;
    assert.ok(ms < 40, `R242-1: parsePluginList 对 80k 空白+${JSON.stringify(sep)} 耗时 ${ms.toFixed(1)}ms >= 40ms`);
    assert.equal(res.synced.length, 1);
  }
}

// ── 3. check-r242-line-separators.mjs win32 仅跳过分叉段 ③ ─────────────────────
{
  const src = readFileSync(join(REPO, 'tests/unit/check-r242-line-separators.mjs'), 'utf8');
  const beforeSection1 = src.slice(0, src.indexOf('── ①'));
  assert.ok(!/process\.platform\s*===\s*['"]win32['"][\s\S]{0,120}process\.exit\(0\)/.test(beforeSection1),
    'R242-1: check-r242-line-separators.mjs 顶层不得对 win32 整份退出');
  const sec3Start = src.indexOf('── ③');
  const sec4Start = src.indexOf('── ④');
  assert.ok(sec3Start > 0 && sec4Start > sec3Start);
  const sec3 = src.slice(sec3Start, sec4Start);
  assert.match(sec3, /process\.platform\s*!==\s*['"]win32['"]|process\.platform\s*===\s*['"]win32['"]/,
    'R242-1: 分叉段 ③ 应按 win32 条件跳过');
}

console.log('check-r258-linear-scan: PASS');
