// 看守:产品源码与脚本里不得出现「字面的」不可见字符(零宽字符、方向控制符、行/段分隔符、BOM、软连字符)。
// 起因:用编辑 / 写文件工具写「反斜杠 u 加四位十六进制」时,转义会被解码成真实字符落盘(已踩 5 次);
// 字面字符肉眼看不见,会被编辑器、格式化、复制粘贴悄悄吃掉,去 BOM 一类的正则因此静默失效;
// 方向控制符还会让审阅者看到的代码与实际执行的不一致。需要这类字符时写成转义,或用 String.fromCharCode 拼。
// 范围:server/、client/src/、scripts/、src-tauri/src/ 下 git 跟踪的代码文件;不含数据文件(.json)与 tests/(测试数据可能有意包含)。
// 本文件自身只用码点数值,不含字面字符。用法: node tests/unit/check-no-literal-invisible-chars.mjs
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const RANGES = [
  [0x200b, 0x200f], // 零宽空格 / 非连接符 / 连接符 / 左右标记
  [0x202a, 0x202e], // 方向嵌入与覆盖
  [0x2060, 0x2064], // 词连接符等
  [0x2066, 0x2069], // 方向隔离
  [0x2028, 0x2029], // 行分隔符、段分隔符
  [0xfeff, 0xfeff], // BOM
  [0x00ad, 0x00ad], // 软连字符
];
const isForbidden = (cp) => RANGES.some(([a, b]) => cp >= a && cp <= b);

const SCOPES = ['server', 'client/src', 'scripts', 'src-tauri/src'];
const CODE_EXT = /\.(?:m?js|cjs|jsx|ts|tsx|rs|css|html|sh|py)$/;

export function findInvisible(text) {
  const hits = [];
  let line = 1;
  for (const ch of text) {
    if (ch === '\n') { line++; continue; }
    const cp = ch.codePointAt(0);
    if (isForbidden(cp)) hits.push({ line, cp });
  }
  return hits;
}

const hex = (cp) => 'U+' + cp.toString(16).toUpperCase().padStart(4, '0');

// 自检:检测函数必须认得出每一个被禁码点,且不误报普通中文与 emoji(防止将来改坏检测逻辑后静默放行)。
for (const [a, b] of RANGES) {
  for (let cp = a; cp <= b; cp++) {
    if (findInvisible('a' + String.fromCodePoint(cp) + 'b').length !== 1) { console.error('自检失败:认不出 ' + hex(cp)); process.exit(2); }
  }
}
if (findInvisible('普通中文与 emoji ' + String.fromCodePoint(0x1f9d1) + ' 不算').length !== 0) { console.error('自检失败:误报普通字符'); process.exit(2); }

const files = execFileSync('git', ['ls-files', '-z', '--', ...SCOPES], { cwd: ROOT, encoding: 'utf8' })
  .split('\0').filter((f) => f && CODE_EXT.test(f));
if (files.length < 50) { console.error('只找到 ' + files.length + ' 个文件,仓库根定位可能有误:' + ROOT); process.exit(2); }

const bad = [];
for (const f of files) {
  let text;
  try { text = readFileSync(join(ROOT, f), 'utf8'); } catch { continue; }
  for (const h of findInvisible(text)) bad.push(f + ':' + h.line + ' ' + hex(h.cp));
}
if (bad.length) {
  console.error('发现字面不可见字符 ' + bad.length + ' 处(请改成转义写法或用 String.fromCharCode 拼):');
  for (const b of bad.slice(0, 40)) console.error('  ' + b);
  process.exit(1);
}
console.log('pass: ' + files.length + ' 个代码文件无字面不可见字符');
