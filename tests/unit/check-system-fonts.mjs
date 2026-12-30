#!/usr/bin/env node
// 字体枚举纯逻辑自检:css 解析(10 项预设 vs 系统族名回退)/双侧归一化去重(系统与内置重名不重复、
// system 空 family 不误吞)/分组置顶(收藏组保序 → 内置组 → 系统组)/多字段关键词检索与「衬线」全局剥离/
// CSS 注入拦截/本地存储读写异常降级。DOM 相关(canvas 探测/queryLocalFonts)靠真浏览器实测。
import assert from 'node:assert/strict';
import {
  DEFAULT_READING_FONT, READING_FONT_STORAGE_KEY, FONT_OPTIONS,
  normFam, readingFontCss, isSafeFontFamily, sanitizeReadingFontId,
  readStoredReadingFont, writeStoredReadingFont,
  buildFontEntries, groupFonts,
} from '../../client/src/utils/systemFonts.js';

// ── 默认预设、10 项内置清单与 readingFontCss ──
assert.equal(DEFAULT_READING_FONT, 'sans', '默认阅读字体为 sans');
assert.equal(FONT_OPTIONS.length, 10, '内置预设升级为 10 项');
assert.deepEqual(
  FONT_OPTIONS.map((f) => f.id),
  ['sans', 'system', 'inter', 'google-sans', 'atkinson', 'newsreader', 'times', 'georgia', 'mono', 'google-sans-code'],
  '内置预设 ID 清单与顺序一致',
);

const sansCss = "'DM Sans', 'Segoe UI', 'PingFang SC', 'Microsoft YaHei UI', 'Noto Sans CJK SC', -apple-system, BlinkMacSystemFont, system-ui, sans-serif";
assert.equal(readingFontCss('sans'), sansCss, '预设 sans 返回中英无衬线栈');
assert.equal(
  readingFontCss('system'),
  "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', 'PingFang SC', 'Microsoft YaHei UI', 'Noto Sans CJK SC', system-ui, sans-serif",
  '预设 system 返回系统原生无衬线栈',
);
assert.equal(
  readingFontCss('inter'),
  "'Inter', 'Segoe UI', 'PingFang SC', 'Microsoft YaHei UI', 'Noto Sans CJK SC', -apple-system, BlinkMacSystemFont, system-ui, sans-serif",
  '预设 inter 返回 Inter 无衬线栈',
);
assert.equal(
  readingFontCss('google-sans'),
  "'Google Sans Flex', 'Segoe UI', 'PingFang SC', 'Microsoft YaHei UI', 'Noto Sans CJK SC', -apple-system, BlinkMacSystemFont, system-ui, sans-serif",
  '预设 google-sans 返回 Google Sans Flex 无衬线栈',
);
assert.equal(
  readingFontCss('atkinson'),
  "'Atkinson Hyperlegible Next', 'Segoe UI', 'PingFang SC', 'Microsoft YaHei UI', 'Noto Sans CJK SC', -apple-system, BlinkMacSystemFont, system-ui, sans-serif",
  '预设 atkinson 返回 Atkinson Hyperlegible Next 无衬线栈',
);
assert.equal(
  readingFontCss('newsreader'),
  "'Newsreader', 'Songti SC', 'Noto Serif CJK SC', 'Source Han Serif SC', 'STSong', 'SimSun', Georgia, serif",
  '预设 newsreader 在既有中文宋体与思源衬线间插入 Noto Serif CJK SC 且既有顺序不变',
);
assert.equal(
  readingFontCss('times'),
  "'Times New Roman', 'Songti SC', 'Noto Serif CJK SC', 'Source Han Serif SC', 'STSong', 'SimSun', Times, serif",
  '预设 times 补齐含 Noto Serif CJK SC 的完整中文衬线回退',
);
assert.equal(
  readingFontCss('georgia'),
  "Georgia, 'Songti SC', 'Noto Serif CJK SC', 'Source Han Serif SC', 'STSong', 'SimSun', 'Times New Roman', serif",
  '预设 georgia 补齐含 Noto Serif CJK SC 的完整中文衬线回退',
);
assert.equal(readingFontCss('mono'), "'JetBrains Mono', ui-monospace, monospace", '预设 mono 保持原栈');
assert.equal(
  readingFontCss('google-sans-code'),
  "'Google Sans Code', 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
  '预设 google-sans-code 返回 Google Sans Code 等宽栈',
);
assert.equal(readingFontCss('PingFang SC'), '"PingFang SC", system-ui, sans-serif', '系统族名回退带兜底');
assert.equal(readingFontCss('未安装的字体'), '"未安装的字体", system-ui, sans-serif', '未知安全值不抛,当族名');

// ── isSafeFontFamily / sanitizeReadingFontId:拦截 CSS 注入与非法值 ──
assert.equal(isSafeFontFamily('PingFang SC'), true, '合法系统族名');
assert.equal(isSafeFontFamily('Source Han Serif SC'), true, '合法多词族名');
assert.equal(isSafeFontFamily('DM Sans'), true, '合法西文字体');
assert.equal(isSafeFontFamily('Google Sans Flex'), true, '合法新西文字体');
assert.equal(isSafeFontFamily('google-sans-code'), true, '合法连字符预设 ID');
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
  'URL(https://evil.example/a.woff2)',
  'uRl(/x.woff2)',
  'Arial\\0022',
  'Foo\\Bar',
  'Arial(1)',
  'Arial/*comment*/',
  'Arial*/',
  'Arial\ncolor:red',
  'Arial\rcolor:red',
  'Arial\tSans',
  'Arial\u2028color:red',
  'Arial\u2029color:red',
  'Arial\u3000Sans',
  'Arial\uFEFF',
  'Arial\u00A0Sans',
  'A'.repeat(513),
  'Arial\x00',
  '<script>',
  'A>B',
  '`Arial`',
];
for (const bad of badInputs) {
  assert.equal(isSafeFontFamily(bad), false, `非法字体名必须被拦截: ${JSON.stringify(bad)}`);
  assert.equal(sanitizeReadingFontId(bad), DEFAULT_READING_FONT, `sanitize 必须回退默认: ${JSON.stringify(bad)}`);
  assert.equal(readingFontCss(bad), sansCss, `readingFontCss 绝不拼接非法值: ${JSON.stringify(bad)}`);
}
assert.equal(readingFontCss('  mono  '), "'JetBrains Mono', ui-monospace, monospace", 'readingFontCss 先 trim 再查预设');
assert.equal(readingFontCss('  google-sans  '), readingFontCss('google-sans'), 'readingFontCss 先 trim 再查新预设');
assert.equal(isSafeFontFamily(' '.repeat(510) + 'Arial'), false, '原始长度超过 512 直接拒绝');
for (const id of ['sans', 'system', 'inter', 'google-sans', 'atkinson', 'newsreader', 'times', 'georgia', 'mono', 'google-sans-code']) {
  assert.equal(sanitizeReadingFontId(id), id, `合法内置预设 ${id} 原样保留`);
}
assert.equal(sanitizeReadingFontId('PingFang SC'), 'PingFang SC', '保留合法系统字体');
assert.equal(sanitizeReadingFontId('  Menlo  '), 'Menlo', '合法系统字体去首尾空白');

// ── normFam 与 buildFontEntries:双侧归一化去重 + system 空 family 防吞 ──
assert.equal(normFam("  'Inter'  "), 'inter', 'normFam 剥单引号与首尾空白并转小写');
assert.equal(normFam('  "Google Sans Flex"  '), 'google sans flex', 'normFam 剥双引号');
assert.equal(normFam(null), '', 'normFam(null) 返回空串不误入去重集合');
assert.equal(normFam(undefined), '', 'normFam(undefined) 返回空串');

const entries = buildFontEntries([
  '  PingFang SC  ', 'Menlo', 'menlo', 'Georgia', 'georgia', 'Times New Roman', 'Songti SC',
  'Inter', 'INTER', '  inter  ', "'Inter'", '"Google Sans Flex"', 'google sans flex',
  'Atkinson Hyperlegible Next', 'Google Sans Code',
  'SF Pro Text', 'Segoe UI',
  'sans', 'system', 'google-sans', 'newsreader', 'Arial"; color: red', 'Bad\uFEFFFont',
]);
const builtins = entries.filter((e) => e.group === 'builtin');
const systems = entries.filter((e) => e.group === 'system');
assert.equal(builtins.length, FONT_OPTIONS.length, '内置 10 种全保留');
assert.ok(builtins.every((e) => typeof e.keywords === 'string' && e.keywords.length > 0), '内置条目透传 keywords');
// 与内置重名(含大小写/空白/引号变体)与预设 id 均过滤;system 的 family:null 不得误吞 SF Pro Text / Segoe UI;系统组内部大小写去重
assert.deepEqual(
  systems.map((e) => e.name),
  ['Menlo', 'PingFang SC', 'Segoe UI', 'SF Pro Text', 'Songti SC'],
  '系统组去重+保留系统原生真实族名+过滤预设id/非法值+排序',
);
assert.equal(systems[0].css, '"Menlo", system-ui, sans-serif', '系统条目 css 用族名');
assert.equal(systems[0].key, 'Menlo', '系统条目 key = 族名');

// ── groupFonts:收藏置顶保序 → 内置 → 系统;收藏优先于分组 ──
const favs = ['PingFang SC', 'google-sans', 'sans'];
const g = groupFonts(entries, favs, '');
assert.deepEqual(g.favorites.map((e) => e.key), ['PingFang SC', 'google-sans', 'sans'], '收藏组按添加顺序保序');
assert.ok(!g.builtins.some((e) => e.key === 'sans' || e.key === 'google-sans'), '已收藏内置不重复出现在内置组');
assert.ok(!g.systems.some((e) => e.key === 'PingFang SC'), '已收藏系统字体不再出现在系统组');
assert.equal(g.builtins.length, FONT_OPTIONS.length - 2, '内置组 = 全部内置减去被收藏的 2 个');

// ── groupFonts:多字段关键词检索 + 「衬线」全局剥离防误中「无衬线」 ──
assert.deepEqual(groupFonts(entries, [], 'song').systems.map((e) => e.name), ['Songti SC'], '搜索 song 命中 Songti SC');
assert.equal(groupFonts(entries, [], 'song').builtins.length, 0, '搜索 song 不命中内置');
assert.deepEqual(groupFonts(entries, [], '等宽').builtins.map((e) => e.key), ['mono', 'google-sans-code'], '搜「等宽」命中 2 套等宽');
assert.deepEqual(groupFonts(entries, ['PingFang SC'], 'ping').favorites.map((e) => e.key), ['PingFang SC'], '搜索同时作用于收藏组');
assert.deepEqual(groupFonts(entries, [], 'ANTIGRAVITY').builtins.map((e) => e.key), ['google-sans', 'google-sans-code'], '大小写不敏感命中 ANTIGRAVITY');
assert.deepEqual(groupFonts(entries, [], 'codex').builtins.map((e) => e.key), ['system', 'inter'], '关键词命中 codex');
assert.deepEqual(groupFonts(entries, [], 'Claude').builtins.map((e) => e.key), ['inter', 'atkinson', 'newsreader'], '关键词命中 Claude');
assert.deepEqual(groupFonts(entries, [], '无障碍').builtins.map((e) => e.key), ['atkinson'], '命中无障碍预设');
const sfRes = groupFonts(entries, [], '  SF Pro  ');
assert.deepEqual(sfRes.builtins.map((e) => e.key), ['system'], '首尾空白 + SF Pro 命中 system 预设');
assert.deepEqual(sfRes.systems.map((e) => e.name), ['SF Pro Text'], '同时命中系统组 SF Pro Text');
assert.deepEqual(groupFonts(entries, [], 'google-sans').builtins.map((e) => e.key), ['google-sans', 'google-sans-code'], '按 key 命中 google-sans');

// 核心边界：搜「衬线」仅命中 3 套衬线，不误中「无衬线」；含多次出现「无衬线」亦被全局剥离
assert.deepEqual(
  groupFonts(entries, [], '衬线').builtins.map((e) => e.key),
  ['newsreader', 'times', 'georgia'],
  '搜「衬线」仅命中 3 套衬线预设',
);
assert.deepEqual(
  groupFonts(entries, [], '无衬线').builtins.map((e) => e.key),
  ['sans', 'system', 'inter', 'google-sans', 'atkinson'],
  '搜「无衬线」命中全部 5 套无衬线预设',
);
const multiNonSerifEntries = [
  { key: 'fake-sans', name: '无衬线 测试 无衬线', css: 'sans-serif', keywords: '无衬线 风格 无衬线', group: 'builtin' },
  { key: 'real-serif', name: '衬线 测试', css: 'serif', keywords: '无衬线对比 衬线', group: 'builtin' },
];
assert.deepEqual(
  groupFonts(multiNonSerifEntries, [], '衬线').builtins.map((e) => e.key),
  ['real-serif'],
  '「无衬线」出现多次时须全局剥离，真实含「衬线」的条目仍可命中',
);

// ── readStoredReadingFont / writeStoredReadingFont:默认不写盘 + SecurityError 降级 ──
{
  const mem = new Map();
  let setCalls = 0;
  const okStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { setCalls += 1; mem.set(k, String(v)); },
  };
  assert.equal(readStoredReadingFont(okStorage), DEFAULT_READING_FONT, '空存储返回默认 sans');
  assert.equal(setCalls, 0, '读取缺失项绝不向本地存储写入默认值');
  assert.equal(writeStoredReadingFont(okStorage, 'google-sans'), 'google-sans', '写入合法预设返回原 id');
  assert.equal(mem.get(READING_FONT_STORAGE_KEY), 'google-sans', '已持久化到 cgui-reading-font');
  assert.equal(readStoredReadingFont(okStorage), 'google-sans', '读回已保存预设');
  assert.equal(writeStoredReadingFont(okStorage, 'URL(https://evil.example/x)'), DEFAULT_READING_FONT, '写入非法值先清洗为默认');
  assert.equal(mem.get(READING_FONT_STORAGE_KEY), DEFAULT_READING_FONT, '存储中仅写入清洗后的默认值');
  mem.set(READING_FONT_STORAGE_KEY, 'Arial"; color: red');
  assert.equal(readStoredReadingFont(okStorage), DEFAULT_READING_FONT, '读到污染值自动回退默认');

  const secErr = Object.assign(new Error('The operation is insecure.'), { name: 'SecurityError' });
  const throwingStorage = {
    getItem: () => { throw secErr; },
    setItem: () => { throw secErr; },
  };
  assert.equal(readStoredReadingFont(throwingStorage), DEFAULT_READING_FONT, 'getItem 抛 SecurityError 时安全降级默认');
  assert.equal(writeStoredReadingFont(throwingStorage, 'inter'), 'inter', 'setItem 抛 SecurityError 时不抛异常并返回合法 id');
  assert.equal(readStoredReadingFont(null), DEFAULT_READING_FONT, 'storage 为 null 时安全降级');
  assert.equal(writeStoredReadingFont(null, 'atkinson'), 'atkinson', 'storage 为 null 时写入不抛');
}

console.log('check-system-fonts: OK');
