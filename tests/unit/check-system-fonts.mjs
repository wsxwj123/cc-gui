#!/usr/bin/env node
// 字体枚举纯逻辑自检:css 解析(预设 vs 系统族名回退)/去重(系统与内置重名不重复)/
// 分组置顶(收藏组保序 → 内置组 → 系统组)/搜索过滤。DOM 相关(canvas 探测/
// queryLocalFonts)不在此测——那部分靠真浏览器实测。
import assert from 'node:assert/strict';
import {
  DEFAULT_READING_FONT, FONT_OPTIONS, readingFontCss, isSafeFontFamily,
  sanitizeReadingFontId, buildFontEntries, groupFonts,
} from '../../client/src/utils/systemFonts.js';

// ── 默认预设与 readingFontCss:预设 id 命中 css;安全系统族名回退;非法值拦截 ──
assert.equal(DEFAULT_READING_FONT, 'sans', '默认阅读字体为 sans');
const sansCss = "'DM Sans', 'Segoe UI', 'PingFang SC', 'Microsoft YaHei UI', 'Noto Sans CJK SC', -apple-system, BlinkMacSystemFont, system-ui, sans-serif";
assert.equal(readingFontCss('sans'), sansCss, '预设 sans 返回中英无衬线栈');
assert.equal(
  readingFontCss('newsreader'),
  "'Newsreader', 'Songti SC', 'Source Han Serif SC', 'STSong', 'SimSun', Georgia, serif",
  '预设 id 返回补齐中文衬线后的 css',
);
assert.equal(readingFontCss('mono'), "'JetBrains Mono', ui-monospace, monospace", '预设 mono');
assert.equal(readingFontCss('PingFang SC'), '"PingFang SC", system-ui, sans-serif', '系统族名回退带兜底');
assert.equal(readingFontCss('未安装的字体'), '"未安装的字体", system-ui, sans-serif', '未知安全值不抛,当族名');

// ── isSafeFontFamily / sanitizeReadingFontId:拦截 CSS 注入与非法值 ──
assert.equal(isSafeFontFamily('PingFang SC'), true, '合法系统族名');
assert.equal(isSafeFontFamily('Source Han Serif SC'), true, '合法多词族名');
assert.equal(isSafeFontFamily('DM Sans'), true, '合法西文字体');
assert.equal(isSafeFontFamily(''), false, '空串拒绝');
assert.equal(isSafeFontFamily('   '), false, '全空白拒绝');
assert.equal(isSafeFontFamily(null), false, 'null 拒绝');
assert.equal(isSafeFontFamily(undefined), false, 'undefined 拒绝');
assert.equal(isSafeFontFamily(123), false, '数字拒绝');
assert.equal(isSafeFontFamily('A'.repeat(129)), false, '超过 128 字符拒绝');
assert.equal(isSafeFontFamily('A'.repeat(128)), true, '128 字符边界允许');
const badInputs = [
  'Arial"; background: red; --x: "',
  "Arial'; color: red",
  'Arial; color: red',
  'Arial} body{display:none}',
  'url(https://evil.example/a.woff2)',
  'Arial\\0022',
  'Arial/*comment*/',
  'Arial\ncolor:red',
  'Arial\u2028color:red',
  'Arial\u2029color:red',
  'Arial\u3000Sans',
  'Arial\uFEFF',
  'Arial\u00A0Sans',
  'A'.repeat(513),
  'Arial\x00',
  '<script>',
  '`Arial`',
];
for (const bad of badInputs) {
  assert.equal(isSafeFontFamily(bad), false, `非法字体名必须被拦截: ${JSON.stringify(bad)}`);
  assert.equal(sanitizeReadingFontId(bad), DEFAULT_READING_FONT, `sanitize 必须回退默认: ${JSON.stringify(bad)}`);
  assert.equal(readingFontCss(bad), sansCss, `readingFontCss 绝不拼接非法值: ${JSON.stringify(bad)}`);
}
assert.equal(readingFontCss('  mono  '), "'JetBrains Mono', ui-monospace, monospace", 'readingFontCss 先 trim 再查预设');
assert.equal(isSafeFontFamily(' '.repeat(510) + 'Arial'), false, '原始长度超过 512 直接拒绝');
assert.equal(sanitizeReadingFontId('newsreader'), 'newsreader', '保留用户主动选择的 newsreader');
assert.equal(sanitizeReadingFontId('PingFang SC'), 'PingFang SC', '保留合法系统字体');
assert.equal(sanitizeReadingFontId('  Menlo  '), 'Menlo', '合法系统字体去首尾空白');

// ── buildFontEntries:内置全保留 + 系统追加 + 去重 + 排序 ──
const entries = buildFontEntries([
  '  PingFang SC  ', 'Menlo', 'Georgia', 'Georgia', 'Times New Roman', 'Songti SC',
  'sans', 'newsreader', 'Arial"; color: red', 'Bad\uFEFFFont',
]);
const builtins = entries.filter((e) => e.group === 'builtin');
const systems = entries.filter((e) => e.group === 'system');
assert.equal(builtins.length, FONT_OPTIONS.length, '内置 5 种全保留');
// Georgia / Times New Roman 与内置同名、sans / newsreader 与预设 id 冲突、注入串与非法空白均过滤;PingFang SC 去首尾空格
assert.deepEqual(systems.map((e) => e.name), ['Menlo', 'PingFang SC', 'Songti SC'], '系统组去重+过滤预设id/非法值+去首尾空白+排序');
assert.equal(systems[0].css, '"Menlo", system-ui, sans-serif', '系统条目 css 用族名');
assert.equal(systems[0].key, 'Menlo', '系统条目 key = 族名');

// ── groupFonts:收藏置顶保序 → 内置 → 系统;收藏优先于分组 ──
const favs = ['PingFang SC', 'sans']; // 一个系统族 + 一个内置 id,故意乱序验保序
const g = groupFonts(entries, favs, '');
assert.deepEqual(g.favorites.map((e) => e.key), ['PingFang SC', 'sans'], '收藏组按收藏添加顺序,不按分组');
assert.ok(!g.builtins.some((e) => e.key === 'sans'), '已收藏的内置不再出现在内置组');
assert.ok(!g.systems.some((e) => e.key === 'PingFang SC'), '已收藏的系统字体不再出现在系统组');
assert.equal(g.builtins.length, FONT_OPTIONS.length - 1, '内置组 = 全部内置减去被收藏的 1 个');

// ── groupFonts:搜索过滤(匹配 name 或 key,大小写不敏感) ──
const s = groupFonts(entries, [], 'song');
assert.deepEqual(s.systems.map((e) => e.name), ['Songti SC'], '搜索 song 命中 Songti SC');
assert.equal(s.builtins.length, 0, '搜索 song 不命中任何内置');
const s2 = groupFonts(entries, [], '等宽');
assert.deepEqual(s2.builtins.map((e) => e.id || e.key), ['mono'], '中文 name 也可搜(等宽→mono)');
const s3 = groupFonts(entries, ['PingFang SC'], 'ping');
assert.deepEqual(s3.favorites.map((e) => e.key), ['PingFang SC'], '搜索同时作用于收藏组');

console.log('check-system-fonts: OK');
