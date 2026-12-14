// 从 playwright 的 json 报告数通过 / 失败 / 跳过。用法: summary.mjs <报告文件>
import fs from 'node:fs';
const f = process.argv[2];
let j; try { j = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { console.log('[r230] 没有读到报告文件:', f); process.exit(0); }
const c = { passed: 0, failed: 0, skipped: 0 };
const walk = (s) => { for (const t of s.specs || []) for (const x of t.tests || []) { const r = x.status; if (r === 'expected') c.passed++; else if (r === 'skipped') c.skipped++; else c.failed++; } for (const k of s.suites || []) walk(k); };
for (const s of j.suites || []) walk(s);
console.log(`[r230] 通过 ${c.passed} / 失败 ${c.failed} / 跳过 ${c.skipped}`);
