// 看守:tests/acceptance/ 下每个套件(一级子目录)都要有找得到的运行入口,三者有一即可:
//   ① 套件根目录有 .sh 脚本;② 套件根目录有 playwright.config.*;
//   ③ 套件根目录的 README.md 里写了运行命令(node --test、npx playwright、bash <脚本>.sh、node <文件>.mjs、npm run、npm test)。
// 起因:2026-12-07 精简套件说明时,两次把没有脚本承担的「跑法」一并删掉,照说明再也启动不了;
//      同次核对发现另有 7 个套件三样都没有,只能翻 git 历史或发版脚本才知道怎么跑。
// 只看套件根目录:放在子目录里的配置(如 r64-genui/browser/playwright.config.js)要由根目录的入口带到。
// 只算 git 跟踪的文件,与提交内容一致,不受本机运行留下的目录影响。tests/acceptance/ 根目录下的散文件不属于任何套件。
// 几个套件共用的辅助文件不要单独占一个套件目录,放到 tests/unit/q8-helpers/ 这类共用位置。
// 用法: node tests/unit/check-acceptance-suite-entry.mjs
// 退出码:0 每个套件都有入口;1 有套件缺入口(逐个列出);2 自检失败或无法枚举套件(不在 git 仓库里等)。
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const PREFIX = 'tests/acceptance/';
const README_COMMAND = /node --test|npx playwright|bash \S+\.sh|node \S+\.mjs|npm (?:run|test)\b/;

// files:套件根目录下(不含子目录)的文件名;readReadme(name) 返回说明全文。返回入口种类,三样都没有时返回 null。
export function entryKind(files, readReadme) {
  if (files.some((f) => f.endsWith('.sh'))) return 'sh';
  if (files.some((f) => /^playwright\.config\./.test(f))) return 'playwright';
  const readme = files.find((f) => /^readme\.md$/i.test(f));
  if (readme && README_COMMAND.test(readReadme(readme))) return 'readme';
  return null;
}

// 自检:每种入口都认得出;三样都没有、或说明里只有用途没有命令时必须判为没有入口(防止将来改坏判断后静默放行)。
const noReadme = () => { throw new Error('不该读说明'); };
const SELF_CHECK = [
  [['run.sh', 'a.spec.mjs'], noReadme, 'sh'],
  [['run-isolated.sh'], noReadme, 'sh'],
  [['playwright.config.mjs', 'a.spec.mjs'], noReadme, 'playwright'],
  [['README.md', 'a.test.mjs'], () => '跑法:node --test tests/acceptance/x/a.test.mjs', 'readme'],
  [['README.md'], () => 'npx playwright test -c tests/acceptance/x/pw.config.mjs', 'readme'],
  [['README.md'], () => 'bash tests/acceptance/x/go.sh', 'readme'],
  [['README.md'], () => 'node tests/acceptance/x/run-all.mjs', 'readme'],
  [['readme.md'], () => 'npm run test:x', 'readme'],
  [['README.md', 'a.test.mjs'], () => '## 验什么\n只写了用途,没写命令', null],
  [['a.test.mjs', 'lib.mjs'], noReadme, null],
  [[], noReadme, null],
];
for (const [files, readReadme, want] of SELF_CHECK) {
  const got = entryKind(files, readReadme);
  if (got !== want) { console.error(`自检失败:${JSON.stringify(files)} 应判为 ${want},实际 ${got}`); process.exit(2); }
}

let tracked;
try {
  tracked = execFileSync('git', ['ls-files', '-z', '--', PREFIX], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    .split('\0').filter(Boolean);
} catch (e) {
  console.error(`在 ${ROOT} 运行 git ls-files 失败,无法枚举套件:${String(e.stderr || e.message).trim().split('\n')[0]}`);
  process.exit(2);
}
const suites = new Map(); // 套件名 → 根目录下的文件名
for (const path of tracked) {
  const [suite, ...inner] = path.slice(PREFIX.length).split('/');
  if (inner.length === 0) continue;
  if (!suites.has(suite)) suites.set(suite, []);
  if (inner.length === 1) suites.get(suite).push(inner[0]);
}
if (suites.size < 100) { console.error(`只找到 ${suites.size} 个套件,仓库根定位可能有误:${ROOT}`); process.exit(2); }

const readReadmeOf = (suite) => (name) => {
  try { return readFileSync(join(ROOT, PREFIX, suite, name), 'utf8'); } catch { return ''; }
};
const counts = { sh: 0, playwright: 0, readme: 0 };
const missing = [];
for (const suite of [...suites.keys()].sort()) {
  const kind = entryKind(suites.get(suite), readReadmeOf(suite));
  if (kind) counts[kind]++;
  else missing.push(suite);
}
if (missing.length) {
  console.error(`${missing.length} 个验收套件找不到运行入口(套件根目录要有 .sh 脚本或 playwright.config.*,或在 README.md 里写明运行命令):`);
  for (const suite of missing) console.error('  ' + PREFIX + suite);
  process.exit(1);
}
console.log(`pass: ${suites.size} 个验收套件都有运行入口(脚本 ${counts.sh} 个、playwright 配置 ${counts.playwright} 个、README 里的命令 ${counts.readme} 个)`);
