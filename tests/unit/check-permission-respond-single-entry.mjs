// 看守:前端对「权限应答」接口的调用只能出现在 respondPermission 里(client/src/hooks/useWebSocket.js)。
// 起因(v0.2.250):手机半死连接下,一次性 POST 应答会静默丢失,命令行永久挂起、刷新后同一弹窗重现。
// respondPermission 负责送达为止的重试、同 id 去重、nonce 补头和终态判断;别处直接 fetch 这个接口
// 就绕过了这些保证。新增应答入口一律调用 respondPermission。
// 用法: node tests/unit/check-permission-respond-single-entry.mjs
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const OWNER = 'client/src/hooks/useWebSocket.js';
const ENDPOINT = /permissions\s*\/\s*respond/g;
const CODE_EXT = /\.(?:m?js|cjs|jsx|ts|tsx|html)$/;

const files = execFileSync('git', ['ls-files', '-z', '--', 'client'], { cwd: ROOT, encoding: 'utf8' })
  .split('\0').filter((f) => f && CODE_EXT.test(f) && !f.endsWith('package-lock.json'));
if (!files.includes(OWNER)) { console.error('找不到 ' + OWNER + ',仓库根定位可能有误:' + ROOT); process.exit(2); }

const problems = [];
for (const f of files) {
  const text = readFileSync(join(ROOT, f), 'utf8');
  const hits = [...text.matchAll(ENDPOINT)].map((m) => m.index);
  if (!hits.length) continue;
  if (f !== OWNER) {
    for (const i of hits) problems.push(f + ':' + (text.slice(0, i).split('\n').length) + ' 直接调用了权限应答接口');
    continue;
  }
  // 自有文件:只许一处,且落在 respondPermission 的函数体里(从它的声明到下一个顶层 export 之间)。
  const start = text.indexOf('export async function respondPermission(');
  const end = start < 0 ? -1 : text.indexOf('\nexport ', start + 1);
  if (start < 0 || end < 0) { problems.push(OWNER + ' 里找不到 respondPermission 的定义'); continue; }
  if (hits.length !== 1) problems.push(OWNER + ' 里出现 ' + hits.length + ' 处权限应答接口(应只有 respondPermission 里的 1 处)');
  for (const i of hits) {
    if (i < start || i > end) problems.push(OWNER + ':' + (text.slice(0, i).split('\n').length) + ' 在 respondPermission 之外调用了权限应答接口');
  }
}
if (problems.length) {
  console.error('权限应答必须经 respondPermission(useWebSocket.js)送达:');
  for (const p of problems) console.error('  ' + p);
  process.exit(1);
}
console.log('pass: ' + files.length + ' 个前端文件里,权限应答接口只在 respondPermission 里调用');
