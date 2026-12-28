#!/usr/bin/env node
// r325 模块 8 静态清零守卫：除「复制品」与历史发版日志外，面向用户的界面文案与服务端产物提示零残留「制品」且零误改「复产物」
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { globSync } from 'glob';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
}

const files = [
  ...globSync('client/src/**/*.{js,jsx,ts,tsx}', {
    cwd: ROOT,
    ignore: ['client/src/generated/**'],
  }),
  'server/routes/artifacts.js',
  'server/services/session-artifacts.js',
];

const badArtifactTerm = [];
const badForkTerm = [];

for (const rel of files) {
  const raw = readFileSync(join(ROOT, rel), 'utf8');
  const cleaned = stripComments(raw);
  const lines = cleaned.split('\n');
  lines.forEach((line, idx) => {
    if (line.includes('复产物')) {
      badForkTerm.push(`${rel}:${idx + 1}: ${line.trim().slice(0, 120)}`);
    }
    // 剔除合法的「复制品」后再检查是否残留「制品」
    const withoutCopy = line.replace(/复制品/g, '');
    if (withoutCopy.includes('制品')) {
      badArtifactTerm.push(`${rel}:${idx + 1}: ${line.trim().slice(0, 120)}`);
    }
  });
}

assert.deepEqual(badForkTerm, [], `不得误改「复制品」为「复产物」:\n${badForkTerm.join('\n')}`);
assert.deepEqual(badArtifactTerm, [], `面向用户的界面/服务端文案残留「制品」:\n${badArtifactTerm.join('\n')}`);

// 确认「复制品」未被误删
const subagentView = readFileSync(join(ROOT, 'client/src/components/SubagentView.jsx'), 'utf8');
assert.ok(subagentView.includes('复制品'), 'SubagentView.jsx 须完整保留「复制品」文案');

console.log('check-r325-artifact-terminology: all passed');
