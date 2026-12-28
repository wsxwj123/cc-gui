// r328 静态守卫：确保代理核心纯模块保持零项目内部依赖（仅允许 node:* 内置模块），保证常驻 daemon 依赖闭包纯净。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

const PURE_MODULES = [
  'server/utils/openai-compat.js',
  'server/utils/api-key-pool.js',
  'server/utils/context-tokens.js',
  'server/utils/upstream-errors.js',
  'server/utils/gemini-compat.js',
];

const STATIC_IMPORT_RE = /\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
const REQUIRE_RE = /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

let checked = 0;
for (const rel of PURE_MODULES) {
  const full = path.join(ROOT, rel);
  const src = fs.readFileSync(full, 'utf8');
  const specifiers = [];
  for (const re of [STATIC_IMPORT_RE, DYNAMIC_IMPORT_RE, REQUIRE_RE]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(src)) !== null) {
      specifiers.push(m[1]);
    }
  }
  for (const spec of specifiers) {
    assert.ok(
      spec.startsWith('node:'),
      `${rel} 违反零项目内部依赖约束，发现非法依赖: ${spec}`,
    );
  }
  if (rel === 'server/utils/api-key-pool.js') {
    assert.deepEqual(specifiers, ['node:crypto'], 'api-key-pool.js 应仅依赖 node:crypto');
  }
  checked += 1;
}

console.log(`PASS: ${checked}/${PURE_MODULES.length} 个零内部依赖纯模块闭包校验通过`);
