// 看守:tests/acceptance/ 下挑端口、核对端口的代码,凡同一行里同时写了 6677 和 6689(本机两个用户实例),
// 也必须写上 6710。受保护端口共 7 个:6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799。
// 起因:2026-12-08 核对发现十来组较早的验收只挡 6677 / 6689:挑空闲端口时可能占用 6710(另一个常驻服务),
//      核对外部传入的端口时也会放行 6710 等受保护端口。各套件各写一份名单,写的时间不同,名单就不一致。
// 只查代码行:跳过以 //、#、* 开头的注释行;只算 git 跟踪的 .mjs / .js / .cjs / .sh 文件。
// 只限在 6700–6999 等段内挑端口的写法可以只列 6677 / 6689 / 6710;不限范围的核对请写全 7 个。
// 用法: node tests/unit/check-acceptance-protected-ports.mjs
// 退出码:0 没有缺 6710 的行;1 有(逐行列出);2 自检失败或无法枚举文件(不在 git 仓库里等)。
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const COMMENT = /^\s*(\/\/|#|\*|\/\*)/;

// 返回缺 6710 的行号(从 1 起)。
export function linesMissing6710(text) {
  const out = [];
  text.split('\n').forEach((line, i) => {
    if (COMMENT.test(line)) return;
    if (/\b6677\b/.test(line) && /\b6689\b/.test(line) && !/\b6710\b/.test(line)) out.push(i + 1);
  });
  return out;
}

// 自检:旧写法(数组、Python 元组、shell case、比较式)必须报出;写全的、注释里的、五位数端口不报。
const CASES = [
  ['if ([6677, 6689].includes(port)) {', 1],
  ['    if port in (6677, 6689):', 1],
  ['case "$port" in 6677|6689) continue ;; esac', 1],
  ['if (port === 6677 || port === 6689) continue;', 1],
  ['if ([6677, 6689, 6710].includes(p)) throw new Error(p);', 0],
  ['case "$PORT" in 6677|6689|6710|8788|8789|8798|8799) exit 1 ;; esac', 0],
  ['// 只挡 6677 / 6689 的旧写法', 0],
  ['# 端口:避开 6677 / 6689', 0],
  [' * 6677 和 6689 是用户实例', 0],
  ['for p in 16677 16689; do :; done', 0],
];
for (const [line, want] of CASES) {
  const got = linesMissing6710(line).length;
  if (got !== want) {
    console.error(`自检失败:${JSON.stringify(line)} 期望 ${want} 处,实际 ${got} 处`);
    process.exit(2);
  }
}

let files;
try {
  files = execFileSync('git', ['ls-files', '-z', '--', 'tests/acceptance/*.mjs', 'tests/acceptance/*.js', 'tests/acceptance/*.cjs', 'tests/acceptance/*.sh'], { cwd: ROOT, encoding: 'utf8' })
    .split('\0').filter(Boolean);
} catch (e) {
  console.error(`无法枚举 tests/acceptance 下的文件:${e.message}`);
  process.exit(2);
}
if (files.length === 0) {
  console.error('tests/acceptance 下一个文件都没枚举到');
  process.exit(2);
}

const bad = [];
for (const f of files) {
  const text = readFileSync(join(ROOT, f), 'utf8');
  for (const n of linesMissing6710(text)) bad.push(`${f}:${n}: ${text.split('\n')[n - 1].trim()}`);
}
if (bad.length) {
  console.error(`${bad.length} 行写了 6677 和 6689,却没有写 6710(受保护端口要写全):`);
  for (const b of bad) console.error('  ' + b);
  process.exit(1);
}
console.log(`ok: ${files.length} 个文件里,写了 6677 和 6689 的代码行都带上了 6710`);
