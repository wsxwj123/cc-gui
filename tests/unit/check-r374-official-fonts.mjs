#!/usr/bin/env node
// r374 官方内置字体资产与合规零依赖守卫：
// 1. client/public/fonts/ 精确 36 枚 .woff2 + 7 份 OFL-*.txt = 43 文件；
// 2. 全部 36 枚 .woff2 具备合法 wOF2 魔数，新增 20 枚 SHA-256 逐一锁定；
// 3. 单族体积上限、新增总增量 <= 1,048,576 B (1,024 KiB)、全目录 <= 1,566,479 B (1,529.76 KiB)；
// 4. 剥注释后校验 index.css 全部 36 段 @font-face（本地文件存在、无外链、font-display: swap、
//    每个 (font-family, font-style) 分组末段含 U+0000-00FF、google-sans 连字抑制与等宽隔离、@theme --font-mono 未改）；
// 5. 7 份 OFL-*.txt 含 SIL OPEN FONT LICENSE Version 1.1；
// 6. 资产文件名、OFL-*.txt 与剥注释后 @font-face src/font-family 对 20 词专有禁用词零命中；
// 7. index.html / index.css / systemFonts.js / App.jsx 非注释区零外部字体主机，index.html 仅 1 条默认 preload；
// 8. skins.js APP_ATTRS 豁免 data-cgui-reading-font，main.jsx 与 sessionStore.js 复用存储纯函数；
// 9. 默认执行零依赖 client/dist/；传 --check-dist 时额外校验 client/dist/fonts/ 全部 43 文件逐一对齐。
// Run: node tests/unit/check-r374-official-fonts.mjs [--check-dist]
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const fontsDir = path.join(root, 'client', 'public', 'fonts');
const distFontsDir = path.join(root, 'client', 'dist', 'fonts');
const checkDist = process.argv.includes('--check-dist');

const EXPECTED_NEW_WOFF2_SHA256 = {
  'googlesansflex-normal-latin-ext.woff2': 'c038416b0295381b4ddf712a6b677b9f3f15c6221a79cbe8d0d5da1fd573b4b4',
  'googlesansflex-normal-latin.woff2': '23b0542994455a3f2ee2ccba25b205a77f40e205b103c0384367ae1897649191',
  'googlesanscode-italic-latin-ext.woff2': 'f67ca237cfe9d0409ae846dae8f957526e45a20d32d1c585f442525439a86d0c',
  'googlesanscode-italic-latin.woff2': 'cbee7f38b73db4cb61e9dd9ec38574ffc273a9db6bb700efa18189fb4b64f27c',
  'googlesanscode-normal-latin-ext.woff2': 'b1b1ede14819c2ef31ff9841fb7515bcec1bd7d9ab17972987926bfc21174fc8',
  'googlesanscode-normal-latin.woff2': '98eee6fe6dc8f6341f80caf9c7e72a5241dd78188d403a12bc6aeb23a3e8c1a3',
  'inter-italic-latin-ext.woff2': '7d263a256b5858b218171435d91c14b299b3aab4eb531f54b92df4ff0a5afe84',
  'inter-italic-latin.woff2': '124b693f9bb5663329a23e21e3b702ed9ae20a8298a1a7213cd56fc187a16800',
  'inter-normal-latin-ext.woff2': '8bc9dee39deab5dc6599980e563c5023053387e4c391f5c419543e493e024c39',
  'inter-normal-latin.woff2': 'dd8a4575be9806105ac3decd02805cd2782fe7c05abb02c582316bc436ce03ae',
  'atkinsonhyperlegiblenext-italic-latin-ext.woff2': '871436be3c2e0104442463df5eabe7eaef5e0172cb6715a720156ef76f70e1ff',
  'atkinsonhyperlegiblenext-italic-latin.woff2': '6e221fe2869a755fdce1ba6c3517f392c3a218d642e1d0207ed2826713db7263',
  'atkinsonhyperlegiblenext-normal-latin-ext.woff2': 'ca1969afa9058a41ced4a08bd54f48835cfe79dc6ccf9050dca7da85c9e0a9d9',
  'atkinsonhyperlegiblenext-normal-latin.woff2': '1e4cea71d75ec427581d6259fc07148a2e60d60d16cabf4b4f5360487b3f9dc3',
  'jetbrainsmono-italic-cyrillic-ext.woff2': 'c1ee2dac3230a8d9dec9564b97d71996d80d2689f29d5fc64e7b1d0994a12554',
  'jetbrainsmono-italic-cyrillic.woff2': '62c8582984ee33242a941f0dee5244950f3aa3670201d5cd5243f7a04752ae20',
  'jetbrainsmono-italic-greek.woff2': '84bf52b56f219f76c5829ee651fc724e2ac0449b4386f53289b3dd78c8c5e16d',
  'jetbrainsmono-italic-vietnamese.woff2': '7661b150de52f508af8fc1b83aa02f2ecef0e909efc4db117aa83e0617ab5d05',
  'jetbrainsmono-italic-latin-ext.woff2': '3c6c272187a97d8e519af98b6c1255dc02108ef26e3b4bef205e3021128d7dc2',
  'jetbrainsmono-italic-latin.woff2': 'e3918da535efc38ebdd4e5d2748de8ecf317e930bb74cd600e8e290ca271fc82',
};

const EXPECTED_NEW_OFLS = [
  'OFL-googlesansflex.txt',
  'OFL-googlesanscode.txt',
  'OFL-inter.txt',
  'OFL-atkinsonhyperlegiblenext.txt',
];

const EXPECTED_ALL_OFLS = [
  'OFL-atkinsonhyperlegiblenext.txt',
  'OFL-dmsans.txt',
  'OFL-googlesanscode.txt',
  'OFL-googlesansflex.txt',
  'OFL-inter.txt',
  'OFL-jetbrainsmono.txt',
  'OFL-newsreader.txt',
];

const FAMILY_LIMITS = [
  { name: 'Google Sans Flex', prefix: 'googlesansflex-', count: 2, maxBytes: 300 * 1024 },
  { name: 'Google Sans Code', prefix: 'googlesanscode-', count: 4, maxBytes: 180 * 1024 },
  { name: 'Inter', prefix: 'inter-', count: 4, maxBytes: 440 * 1024 },
  { name: 'Atkinson Hyperlegible Next', prefix: 'atkinsonhyperlegiblenext-', count: 4, maxBytes: 180 * 1024 },
  { name: 'JetBrains Mono Italic', prefix: 'jetbrainsmono-italic-', count: 6, maxBytes: 100 * 1024 },
];

const MAX_NEW_BYTES = 1_048_576; // 1,024 KiB (1.0 MiB)
const MAX_TOTAL_DIR_BYTES = 1_566_479; // 1,529.76 KiB (<= 1,530 KiB)

const BANNED_PROPRIETARY_TERMS = [
  'Anthropic', 'Anthropicons', 'OpenAI', 'Dinamo',
  'SF Pro', 'SFPro', 'SF Mono', 'SFMono',
  'Segoe UI', 'PingFang', 'Songti', 'YaHei',
  'Menlo', 'Consolas', 'Hiragino', 'Cascadia', 'Aptos',
  'San Francisco', 'Product Sans', 'Tiempos',
];

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function stripCssComments(src) {
  let out = '';
  let inComment = false;
  let quote = null;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (inComment) {
      if (ch === '*' && next === '/') { inComment = false; i++; }
      else if (ch === '\n') out += '\n';
      continue;
    }
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < src.length) { out += src[++i]; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; out += ch; continue; }
    if (ch === '/' && next === '*') { inComment = true; i++; continue; }
    out += ch;
  }
  assert.equal(inComment, false, 'CSS 存在未闭合块注释');
  return out;
}

function stripJsComments(src) {
  let out = '';
  let quote = null;
  let inBlock = false;
  let inLine = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (inLine) {
      if (ch === '\n') { inLine = false; out += '\n'; }
      continue;
    }
    if (inBlock) {
      if (ch === '*' && next === '/') { inBlock = false; i++; }
      else if (ch === '\n') out += '\n';
      continue;
    }
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < src.length) { out += src[++i]; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; out += ch; continue; }
    if (ch === '/' && next === '/') { inLine = true; i++; continue; }
    if (ch === '/' && next === '*') { inBlock = true; i++; continue; }
    out += ch;
  }
  return out;
}

function scanBannedTerms(text, label) {
  const hits = [];
  for (const term of BANNED_PROPRIETARY_TERMS) {
    const re = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    if (re.test(text)) hits.push(`${label} 命中禁用词 ${term}`);
  }
  return hits;
}

let passed = 0;
let failed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}\n      ${String(err?.message || err)}`);
  }
}

const dirEntries = fs.readdirSync(fontsDir).sort();
const woff2Files = dirEntries.filter((f) => f.endsWith('.woff2'));
const oflFiles = dirEntries.filter((f) => /^OFL-.*\.txt$/.test(f));

check('1. client/public/fonts/ 文件清单精确为 36 枚 .woff2 + 7 份 OFL-*.txt = 43 文件', () => {
  assert.equal(woff2Files.length, 36, `期望 36 枚 .woff2，实际 ${woff2Files.length}`);
  assert.deepEqual(oflFiles, EXPECTED_ALL_OFLS, 'OFL-*.txt 文件清单不匹配');
  assert.equal(dirEntries.length, 43, `期望共 43 文件，实际 ${dirEntries.length}`);
});

check('2. 全部 36 枚 .woff2 具备合法 wOF2 魔数，且新增 20 枚 SHA-256 逐一锁定', () => {
  for (const f of woff2Files) {
    const buf = fs.readFileSync(path.join(fontsDir, f));
    assert.ok(buf.length > 64, `${f} 体积异常过小: ${buf.length}`);
    assert.equal(buf.readUInt32BE(0), 0x774F4632, `${f} 缺少合法 wOF2 魔数`);
  }
  const newNames = Object.keys(EXPECTED_NEW_WOFF2_SHA256);
  assert.equal(newNames.length, 20, 'SHA-256 锁定表应精确包含 20 枚新增 .woff2');
  for (const [name, expectedSha] of Object.entries(EXPECTED_NEW_WOFF2_SHA256)) {
    const full = path.join(fontsDir, name);
    assert.ok(fs.existsSync(full), `缺少新增字体文件: ${name}`);
    const actualSha = sha256File(full);
    assert.equal(actualSha, expectedSha, `${name} SHA-256 不匹配`);
  }
});

check('3. 单族体积上限、新增总增量 <= 1,048,576 B、全目录 <= 1,566,479 B', () => {
  for (const fam of FAMILY_LIMITS) {
    const matched = woff2Files.filter((f) => f.startsWith(fam.prefix));
    assert.equal(matched.length, fam.count, `${fam.name} 文件数应为 ${fam.count}，实际 ${matched.length}`);
    const bytes = matched.reduce((sum, f) => sum + fs.statSync(path.join(fontsDir, f)).size, 0);
    assert.ok(bytes <= fam.maxBytes, `${fam.name} 超出单族上限: ${bytes} B > ${fam.maxBytes} B`);
  }
  const newFiles = [...Object.keys(EXPECTED_NEW_WOFF2_SHA256), ...EXPECTED_NEW_OFLS];
  const newBytes = newFiles.reduce((sum, f) => sum + fs.statSync(path.join(fontsDir, f)).size, 0);
  assert.ok(newBytes <= MAX_NEW_BYTES, `新增总增量超限: ${newBytes} B > ${MAX_NEW_BYTES} B`);

  const newOflBytes = EXPECTED_NEW_OFLS.reduce((sum, f) => sum + fs.statSync(path.join(fontsDir, f)).size, 0);
  assert.ok(newOflBytes <= 24 * 1024, `4 份新 OFL 体积超限: ${newOflBytes} B > 24 KiB`);

  const totalBytes = dirEntries.reduce((sum, f) => sum + fs.statSync(path.join(fontsDir, f)).size, 0);
  assert.ok(totalBytes <= MAX_TOTAL_DIR_BYTES, `全目录总大小超限: ${totalBytes} B > ${MAX_TOTAL_DIR_BYTES} B`);
});

check('4. index.css 剥注释后 36 段 @font-face 完整合规、每组 latin 置末且连字隔离就位', () => {
  const cssRaw = fs.readFileSync(path.join(root, 'client', 'src', 'index.css'), 'utf8');
  const css = stripCssComments(cssRaw);
  const blocks = [...css.matchAll(/@font-face\s*\{([^}]+)\}/g)].map((m) => m[1]);
  assert.equal(blocks.length, 36, `期望 36 段 @font-face，实际 ${blocks.length}`);

  const groups = new Map();
  const referenced = new Set();
  for (const [idx, body] of blocks.entries()) {
    const fam = body.match(/font-family\s*:\s*([^;]+);/)?.[1]?.trim();
    const style = body.match(/font-style\s*:\s*([^;]+);/)?.[1]?.trim();
    const display = body.match(/font-display\s*:\s*([^;]+);/)?.[1]?.trim();
    const src = body.match(/src\s*:\s*([^;]+);/)?.[1]?.trim();
    const urange = body.match(/unicode-range\s*:\s*([^;]+);/)?.[1]?.trim();
    assert.ok(fam && style && src && urange, `第 ${idx + 1} 段 @font-face 缺少核心属性`);
    assert.equal(display, 'swap', `第 ${idx + 1} 段 @font-face (${fam} ${style}) 须为 font-display: swap`);
    assert.doesNotMatch(src, /https?:\/\//i, `第 ${idx + 1} 段 @font-face 不得含外链`);
    const urlMatch = src.match(/url\(['"]?\/fonts\/([^'")]+)['"]?\)/);
    assert.ok(urlMatch, `第 ${idx + 1} 段 @font-face src 须指向 /fonts/<file>: ${src}`);
    const fname = urlMatch[1];
    assert.ok(fs.existsSync(path.join(fontsDir, fname)), `@font-face 引用的文件不存在: ${fname}`);
    referenced.add(fname);
    const key = `${fam}|${style}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ fname, urange });
  }
  assert.equal(referenced.size, 36, `36 枚 .woff2 须全部被 @font-face 引用，实际 ${referenced.size}`);
  for (const [key, list] of groups.entries()) {
    const last = list[list.length - 1];
    assert.ok(
      last.urange.includes('U+0000-00FF'),
      `分组 ${key} 最后一条 @font-face (${last.fname}) 的 unicode-range 必须含 U+0000-00FF`,
    );
  }

  // Google Sans Flex 连字抑制与等宽/终端隔离规则（含 .tc-diff-rows 并在 .tc-diff-note-slot 维持自然语言抑制）
  assert.match(
    css,
    /:root\[data-cgui-reading-font="google-sans"\]\s*\{[^}]*font-variant-ligatures\s*:\s*no-contextual\s*;/s,
    '缺少 google-sans 根级上下文连字抑制规则',
  );
  assert.match(
    css,
    /:root\[data-cgui-reading-font="google-sans"\]\s+:where\(code,\s*pre,\s*kbd,\s*samp,\s*\.font-mono,\s*\.tc-mono,\s*\.tc-code,\s*\.tc-diff-rows,\s*\.xterm\)\s*\{[^}]*font-variant-ligatures\s*:\s*normal\s*;/s,
    '缺少 google-sans 代码/差异行/终端容器连字恢复 normal 隔离规则',
  );
  assert.match(
    css,
    /:root\[data-cgui-reading-font="google-sans"\]\s+:where\(\.tc-diff-note-slot\)\s*\{[^}]*font-variant-ligatures\s*:\s*no-contextual\s*;/s,
    '缺少 .tc-diff-note-slot 自然语言批注槽上下文连字抑制规则',
  );
  const grepCardSrc = fs.readFileSync(path.join(root, 'client', 'src', 'components', 'tools', 'GrepGlobCard.jsx'), 'utf8');
  assert.match(
    grepCardSrc,
    /tc-block\s+font-mono\b/,
    'GrepGlobCard.jsx 的等宽结果容器须带 font-mono 类以保持正常代码连字',
  );
  // @theme --font-mono 未被修改
  assert.match(
    css,
    /@theme\s*\{[^}]*--font-mono\s*:\s*'JetBrains Mono',\s*ui-monospace,\s*SFMono-Regular,\s*monospace\s*;/s,
    '@theme --font-mono 不得改动',
  );
});

check('5. 7 份 OFL-*.txt 含 SIL OFL 1.1 正文，且资产文件名/OFL/@font-face 零 20 词专有禁用词', () => {
  assert.equal(BANNED_PROPRIETARY_TERMS.length, 20, '专有禁用词清单应为 20 词');
  const hits = [];
  for (const f of dirEntries) {
    hits.push(...scanBannedTerms(f, `文件名(${f})`));
  }
  for (const ofl of EXPECTED_ALL_OFLS) {
    const txt = fs.readFileSync(path.join(fontsDir, ofl), 'utf8');
    assert.ok(txt.includes('SIL OPEN FONT LICENSE Version 1.1'), `${ofl} 缺少 SIL OPEN FONT LICENSE Version 1.1`);
    hits.push(...scanBannedTerms(txt, `许可证(${ofl})`));
  }
  const css = stripCssComments(fs.readFileSync(path.join(root, 'client', 'src', 'index.css'), 'utf8'));
  for (const m of css.matchAll(/@font-face\s*\{([^}]+)\}/g)) {
    const body = m[1];
    const fam = body.match(/font-family\s*:\s*([^;]+);/)?.[1] || '';
    const src = body.match(/src\s*:\s*([^;]+);/)?.[1] || '';
    hits.push(...scanBannedTerms(`${fam} ${src}`, '@font-face'));
  }
  assert.deepEqual(hits, [], `专有禁用词扫描失败:\n${hits.join('\n')}`);
});

check('6. 核心入口非注释区零外部字体主机，index.html 仅保留 1 条默认 preload', () => {
  const hostRe = /fonts\.googleapis\.com|fonts\.gstatic\.com/i;
  const htmlClean = fs.readFileSync(path.join(root, 'client', 'index.html'), 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  const cssClean = stripCssComments(fs.readFileSync(path.join(root, 'client', 'src', 'index.css'), 'utf8'));
  const sysClean = stripJsComments(fs.readFileSync(path.join(root, 'client', 'src', 'utils', 'systemFonts.js'), 'utf8'));
  const appClean = stripJsComments(fs.readFileSync(path.join(root, 'client', 'src', 'App.jsx'), 'utf8'));

  assert.doesNotMatch(htmlClean, hostRe, 'client/index.html 非注释区不得含外网字体域名');
  assert.doesNotMatch(cssClean, hostRe, 'client/src/index.css 非注释区不得含外网字体域名');
  assert.doesNotMatch(sysClean, hostRe, 'client/src/utils/systemFonts.js 非注释区不得含外网字体域名');
  assert.doesNotMatch(appClean, hostRe, 'client/src/App.jsx 非注释区不得含外网字体域名');

  const links = [...htmlClean.matchAll(/<link\b[^>]*>/gi)].map((m) => m[0]);
  const fontPreloads = links.filter((tag) => /\brel\s*=\s*["']?preload["']?/i.test(tag) && /\bas\s*=\s*["']?font["']?/i.test(tag));
  assert.equal(fontPreloads.length, 1, `client/index.html 应仅有 1 条字体 preload，实际 ${fontPreloads.length}`);
  assert.match(fontPreloads[0], /href\s*=\s*["']\/fonts\/dmsans-normal-latin\.woff2["']/i, '唯一 preload 须为 dmsans-normal-latin.woff2');
});

check('7. skins.js APP_ATTRS 豁免 data-cgui-reading-font 且 main.jsx/sessionStore.js 共用存储纯函数', () => {
  const skinsSrc = fs.readFileSync(path.join(root, 'client', 'src', 'utils', 'skins.js'), 'utf8');
  const appAttrsLine = skinsSrc.match(/const APP_ATTRS\s*=\s*new Set\(\[([^\]]+)\]\)/)?.[1] || '';
  assert.ok(appAttrsLine.includes("'data-cgui-reading-font'"), 'skins.js APP_ATTRS 必须包含 data-cgui-reading-font');

  const mainSrc = fs.readFileSync(path.join(root, 'client', 'src', 'main.jsx'), 'utf8');
  assert.match(mainSrc, /readStoredReadingFont/, 'main.jsx 须复用 readStoredReadingFont');

  const storeSrc = fs.readFileSync(path.join(root, 'client', 'src', 'stores', 'sessionStore.js'), 'utf8');
  assert.match(storeSrc, /readStoredReadingFont/, 'sessionStore.js 须复用 readStoredReadingFont');
  assert.match(storeSrc, /writeStoredReadingFont/, 'sessionStore.js 须复用 writeStoredReadingFont');
  assert.match(storeSrc, /setAttribute\('data-cgui-reading-font',\s*'google-sans'\)/, 'applyReadingFont 须在 google-sans 时写入属性');
  assert.match(storeSrc, /removeAttribute\('data-cgui-reading-font'\)/, 'applyReadingFont 须在非 google-sans 时移除属性');
});

if (checkDist) {
  check('8. [--check-dist] client/dist/fonts/ 精确存在且与 client/public/fonts/ 全部 43 文件逐一对齐', () => {
    assert.ok(fs.existsSync(distFontsDir), 'client/dist/fonts/ 不存在，请先运行前端构建');
    const distEntries = fs.readdirSync(distFontsDir).sort();
    assert.deepEqual(distEntries, dirEntries, 'client/dist/fonts/ 与 client/public/fonts/ 文件清单不一致');
    let distTotal = 0;
    for (const f of dirEntries) {
      const pubPath = path.join(fontsDir, f);
      const distPath = path.join(distFontsDir, f);
      const pubSize = fs.statSync(pubPath).size;
      const distSize = fs.statSync(distPath).size;
      assert.equal(distSize, pubSize, `dist/fonts/${f} 大小与 public/fonts/${f} 不一致`);
      assert.equal(sha256File(distPath), sha256File(pubPath), `dist/fonts/${f} SHA-256 与 public/fonts/${f} 不一致`);
      distTotal += distSize;
    }
    assert.ok(distTotal <= MAX_TOTAL_DIR_BYTES, `client/dist/fonts/ 总大小超限: ${distTotal} B > ${MAX_TOTAL_DIR_BYTES} B`);
  });
}

console.log(`\ncheck-r374-official-fonts${checkDist ? ' (--check-dist)' : ''}: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
