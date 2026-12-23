#!/usr/bin/env node
// r275 Phase 1: 智能文件名切分与重名父目录检测单测
// node tests/unit/check-r275-file-label.mjs
import assert from 'node:assert/strict';
import {
  SMART_FILE_EXT_RE,
  detectDuplicateBasenames,
  estimateDisplayColumns,
  formatAttachmentTitle,
  formatSmartFileParts,
  resolveAttachmentLabelSource,
  shouldSplitFileExt,
} from '../../client/src/utils/fileLabel.js';

let pass = 0;
let fail = 0;
function check(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail += 1;
    console.error(`  ✗ ${name}\n    ${e.message}`);
  }
}

check('1. 复合扩展名完整保留（.test.tsx / .spec.mjs / .d.ts / .min.js / .module.css / .config.ts / .stories.tsx / .tar.gz）', () => {
  assert.ok(SMART_FILE_EXT_RE instanceof RegExp);
  const cases = [
    ['src/utils/layout-budget-helper.test.tsx', 'layout-budget-helper', '.test.tsx'],
    ['tests/e2e/topbar.spec.mjs', 'topbar', '.spec.mjs'],
    ['types/global.d.ts', 'global', '.d.ts'],
    ['dist/vendor.min.js', 'vendor', '.min.js'],
    ['src/styles/Sidebar.module.css', 'Sidebar', '.module.css'],
    ['vite.config.ts', 'vite', '.config.ts'],
    ['src/Button.stories.tsx', 'Button', '.stories.tsx'],
    ['backups/cc-gui-0.2.486.tar.gz', 'cc-gui-0.2.486', '.tar.gz'],
  ];
  for (const [p, expectedStem, expectedExt] of cases) {
    const parts = formatSmartFileParts(p);
    assert.equal(parts.stem, expectedStem, `${p} stem`);
    assert.equal(parts.ext, expectedExt, `${p} ext`);
    assert.equal(parts.basename, expectedStem + expectedExt);
    assert.equal(parts.fullPath, p);
  }
});

check('2. 重名文件自动补最近一级父目录，唯一文件名不补父目录', () => {
  const paths = [
    'module-a/components/index.tsx',
    'module-b/routes/index.tsx',
    'src/utils/layoutBudget.js',
  ];
  const dupes = detectDuplicateBasenames(paths);
  assert.ok(dupes.has('index.tsx'));
  assert.ok(!dupes.has('layoutbudget.js'));

  const a = formatSmartFileParts(paths[0], dupes);
  assert.equal(a.isDuplicate, true);
  assert.equal(a.parentDir, 'components');
  assert.equal(a.displayName, 'components/index.tsx');

  const b = formatSmartFileParts(paths[1], dupes);
  assert.equal(b.isDuplicate, true);
  assert.equal(b.parentDir, 'routes');
  assert.equal(b.displayName, 'routes/index.tsx');

  const unique = formatSmartFileParts(paths[2], dupes);
  assert.equal(unique.isDuplicate, false);
  assert.equal(unique.parentDir, '');
  assert.equal(unique.displayName, 'layoutBudget.js');
});

check('3. 兼容 Windows 反斜杠路径与大小写不敏感重名检测，同路径重复不误报', () => {
  const winPaths = [
    'C:\\Users\\dev\\proj\\module-a\\Index.tsx',
    'C:\\Users\\dev\\proj\\module-b\\index.tsx',
    'C:\\index.tsx',
    'C:\\Users\\dev\\proj\\src\\App.jsx',
    'C:/Users/dev/proj/src/App.jsx', // 与上一条为同一路径不同分隔符
  ];
  const dupes = detectDuplicateBasenames(winPaths);
  assert.ok(dupes.has('index.tsx'), 'Windows 大小写不同同名文件应识别为重名');
  assert.ok(!dupes.has('app.jsx'), '同一路径仅分隔符不同不应误报为重名');

  const p1 = formatSmartFileParts(winPaths[0], dupes);
  assert.equal(p1.basename, 'Index.tsx');
  assert.equal(p1.parentDir, 'module-a');
  assert.equal(p1.displayName, 'module-a/Index.tsx');

  // 根盘符 C:\index.tsx 不把 C: 当作父目录展示
  const rootFile = formatSmartFileParts(winPaths[2], dupes);
  assert.equal(rootFile.basename, 'index.tsx');
  assert.equal(rootFile.parentDir, '');
  assert.equal(rootFile.displayName, 'index.tsx');

  // UNC 混合斜杠路径：同一共享文件不同斜杠写法不误报重名，不同子目录同名文件正常检出重名
  const uncPaths = [
    '\\\\server\\share\\a.ts',
    '//server/share/a.ts',
    '\\\\server\\share\\dir1\\dup.ts',
    '//server/share/dir2/dup.ts',
  ];
  const uncDupes = detectDuplicateBasenames(uncPaths);
  assert.ok(!uncDupes.has('a.ts'), 'UNC 路径反斜杠与双正斜杠写法应归一化为同一路径不误报重名');
  assert.ok(uncDupes.has('dup.ts'), 'UNC 不同目录下的同名文件应正常识别为重名');
  assert.equal(formatSmartFileParts(uncPaths[2], uncDupes).displayName, 'dir1/dup.ts');
  assert.equal(formatSmartFileParts(uncPaths[3], uncDupes).displayName, 'dir2/dup.ts');
});

check('4. 不误切纯版本号点号、点文件与无扩展名文件；多点号代码文件正常保留真实扩展名', () => {
  // 纯版本号 / 日期尾缀不得被误切为扩展名
  for (const name of ['release-v1.2.3', 'dir/node-v20.11.0', 'README.2026', 'claude-3.5']) {
    const p = formatSmartFileParts(name);
    assert.equal(p.ext, '', `${name} 不应切出纯数字版本号作为扩展名`);
    assert.equal(p.stem, p.basename);
  }

  // 版本号后带真实扩展名时正确切出扩展名
  const dmg = formatSmartFileParts('dist/cc-gui-v0.2.486.dmg');
  assert.equal(dmg.stem, 'cc-gui-v0.2.486');
  assert.equal(dmg.ext, '.dmg');

  const multiDot = formatSmartFileParts('src/foo.bar.v2.layout-budget-helper.test.tsx');
  assert.equal(multiDot.stem, 'src/foo.bar.v2.layout-budget-helper'.split('/').pop());
  assert.equal(multiDot.ext, '.test.tsx');

  // 点文件与无扩展名文件
  const gitignore = formatSmartFileParts('.gitignore');
  assert.equal(gitignore.stem, '.gitignore');
  assert.equal(gitignore.ext, '');

  const eslint = formatSmartFileParts('project/.eslintrc.json');
  assert.equal(eslint.stem, '.eslintrc');
  assert.equal(eslint.ext, '.json');

  const makefile = formatSmartFileParts('Makefile');
  assert.equal(makefile.stem, 'Makefile');
  assert.equal(makefile.ext, '');

  // 空输入兜底
  const empty = formatSmartFileParts('');
  assert.equal(empty.displayName, '');
  assert.equal(empty.ext, '');
});

check('5. r284 resolveAttachmentLabelSource：优先保留上传原文件名，真实本地路径同名仍可区分，支持无 name/空输入兜底', () => {
  // 1) 上传附件：path 为临时 UUID 路径，name 为用户原文件名 -> 返回原文件名
  assert.equal(
    resolveAttachmentLabelSource({
      name: 'r284-report.pdf',
      path: '/var/folders/zx/T/cgui-attachments/82234130-f85b-4046-81d6-2de54147004f.pdf',
    }),
    'r284-report.pdf',
  );
  assert.equal(
    resolveAttachmentLabelSource({
      name: '季度报告-v2.pdf',
      path: 'C:\\Users\\dev\\AppData\\Local\\Temp\\cgui-attachments\\99aa11bb.pdf',
    }),
    '季度报告-v2.pdf',
  );

  // 2) 真实本地路径：path basename 与 name 一致（含大小写与 Windows 反斜杠）-> 返回 path 保留父目录区分
  const localAttachments = [
    { name: 'index.ts', path: 'src/module-a/index.ts' },
    { name: 'Index.ts', path: 'C:\\repo\\module-b\\index.ts' },
  ];
  const sources = localAttachments.map(resolveAttachmentLabelSource);
  assert.deepEqual(sources, ['src/module-a/index.ts', 'C:\\repo\\module-b\\index.ts']);
  const dupes = detectDuplicateBasenames(sources);
  assert.ok(dupes.has('index.ts'));
  assert.equal(formatSmartFileParts(sources[0], dupes).displayName, 'module-a/index.ts');
  assert.equal(formatSmartFileParts(sources[1], dupes).displayName, 'module-b/index.ts');

  // 3) 无 name 或空白 name 兜底回落 path
  assert.equal(
    resolveAttachmentLabelSource({ path: 'src/components/very-long-layout-budget-controller.test.tsx' }),
    'src/components/very-long-layout-budget-controller.test.tsx',
  );
  assert.equal(
    resolveAttachmentLabelSource({ name: '   ', path: 'docs/spec.md' }),
    'docs/spec.md',
  );

  // 4) 仅有 name（例如上传中尚无 path）
  assert.equal(resolveAttachmentLabelSource({ name: 'uploading.png' }), 'uploading.png');

  // 5) macOS APFS NFD 路径与浏览器 NFC File.name 视为一致，保留本地 path
  const nfcName = 'caf\u00e9.pdf';
  const nfdPath = '/Users/dev/docs/cafe\u0301.pdf';
  assert.notEqual(nfcName, 'cafe\u0301.pdf', '确认测试用例本身区分 NFC 与 NFD 码点序列');
  assert.equal(resolveAttachmentLabelSource({ name: nfcName, path: nfdPath }), nfdPath);

  // 6) 纯分隔符畸形 name 不采信，回落 path；含路径分隔符的 name 保持规范化语义
  assert.equal(resolveAttachmentLabelSource({ name: '/', path: '/tmp/a.pdf' }), '/tmp/a.pdf');
  assert.equal(resolveAttachmentLabelSource({ name: '///', path: '/tmp/b.pdf' }), '/tmp/b.pdf');
  assert.equal(resolveAttachmentLabelSource({ name: '\\\\', path: 'C:\\tmp\\c.pdf' }), 'C:\\tmp\\c.pdf');
  assert.equal(resolveAttachmentLabelSource({ name: 'sub/report.pdf', path: '/tmp/cgui-attachments/uuid.pdf' }), 'sub/report.pdf');

  // 7) 空输入 / 非法输入兜底
  assert.equal(resolveAttachmentLabelSource(null), '');
  assert.equal(resolveAttachmentLabelSource(undefined), '');
  assert.equal(resolveAttachmentLabelSource({}), '');
  assert.equal(resolveAttachmentLabelSource({ name: '', path: '' }), '');
});

check('6. r284 estimateDisplayColumns 与 shouldSplitFileExt：按显示列宽与容器宽度分档决定是否拆出固定扩展名', () => {
  // CJK/全角按 2 列，ASCII 按 1 列
  assert.equal(estimateDisplayColumns(''), 0);
  assert.equal(estimateDisplayColumns(null), 0);
  assert.equal(estimateDisplayColumns('r284-report.pdf'), 15);
  assert.equal(estimateDisplayColumns('季度报告-v2.png'), 15);
  assert.equal(estimateDisplayColumns('2026年度季度财务分析汇总.pdf'), 28);
  assert.equal(estimateDisplayColumns('ＡＢ.txt'), 8);

  // w-16 待发图片缩略图底条（maxCols = 14）
  assert.equal(shouldSplitFileExt(formatSmartFileParts('r284-shot.png'), 14), false);
  assert.equal(shouldSplitFileExt(formatSmartFileParts('季度报告-v2.png'), 14), true);
  assert.equal(shouldSplitFileExt(formatSmartFileParts('r284-screenshot.png'), 14), true);

  // w-40 待发文件卡片（默认 maxCols = 16）
  assert.equal(shouldSplitFileExt(formatSmartFileParts('r284-report.pdf')), false);
  assert.equal(shouldSplitFileExt(formatSmartFileParts('2026年度季度财务分析汇总.pdf')), true);
  assert.equal(shouldSplitFileExt(formatSmartFileParts('budget-helper.stories.tsx')), true);

  // max-w-[260px] 已发消息气泡附件卡（maxCols = 24）
  assert.equal(shouldSplitFileExt(formatSmartFileParts('季度报告-v2.pdf'), 24), false);
  assert.equal(shouldSplitFileExt(formatSmartFileParts('2026年度季度财务分析汇总.pdf'), 24), true);

  // 无扩展名文件即使超长也不拆分
  assert.equal(shouldSplitFileExt(formatSmartFileParts('Makefile-very-long-name-without-extension'), 14), false);
  assert.equal(shouldSplitFileExt(null, 14), false);

  // NFD 组合音标先 NFC 归一化再估算列宽，与 NFC 等宽
  assert.equal(estimateDisplayColumns('cafe\u0301.pdf'), 8);
  assert.equal(estimateDisplayColumns('caf\u00e9.pdf'), 8);
});

check('7. r284 formatAttachmentTitle 与 NFD/NFC 混合重名检测', () => {
  // 1) 上传 UUID 路径：同时保留完整原文件名与路径，避免超长原名截断后悬停无法看全
  const uploadedAtt = {
    name: '2026年度季度财务分析汇总报告-终版.pdf',
    path: '/var/folders/zx/T/cgui-attachments/82234130-f85b-4046-81d6-2de54147004f.pdf',
  };
  const uploadedParts = formatSmartFileParts(resolveAttachmentLabelSource(uploadedAtt));
  assert.equal(
    formatAttachmentTitle(uploadedAtt, uploadedParts),
    '2026年度季度财务分析汇总报告-终版.pdf\n/var/folders/zx/T/cgui-attachments/82234130-f85b-4046-81d6-2de54147004f.pdf',
  );

  // 2) 真实本地路径与无 name 仅 path：原样返回路径不重复拼接
  const localAtt = { name: 'index.ts', path: 'src/module-a/index.ts' };
  const localParts = formatSmartFileParts(resolveAttachmentLabelSource(localAtt));
  assert.equal(formatAttachmentTitle(localAtt, localParts), 'src/module-a/index.ts');

  const pathOnlyAtt = { path: 'src/components/very-long-layout-budget-controller.test.tsx' };
  const pathOnlyParts = formatSmartFileParts(resolveAttachmentLabelSource(pathOnlyAtt));
  assert.equal(formatAttachmentTitle(pathOnlyAtt, pathOnlyParts), 'src/components/very-long-layout-budget-controller.test.tsx');

  // 3) 空白 path 不短路覆盖 name；仅 name 与空输入兜底
  const blankPathAtt = { name: 'doc.pdf', path: '   ' };
  const blankPathParts = formatSmartFileParts(resolveAttachmentLabelSource(blankPathAtt));
  assert.equal(formatAttachmentTitle(blankPathAtt, blankPathParts), 'doc.pdf');
  assert.equal(formatAttachmentTitle({ name: 'only-name.png' }, formatSmartFileParts('only-name.png')), 'only-name.png');
  assert.equal(formatAttachmentTitle(null, null), '');

  // 4) NFD/NFC 混合重名检测：同路径不误报，不同目录同名正确检出并双向命中父目录
  const samePathMixed = [
    '/Users/dev/docs/cafe\u0301.pdf',
    '/Users/dev/docs/caf\u00e9.pdf',
  ];
  const sameDupes = detectDuplicateBasenames(samePathMixed);
  assert.equal(sameDupes.size, 0, '同路径 NFD 与 NFC 写法不应误报为重名');

  const diffDirMixed = [
    '/Users/dev/dir-a/cafe\u0301.pdf',
    '/Users/dev/dir-b/caf\u00e9.pdf',
  ];
  const diffDupes = detectDuplicateBasenames(diffDirMixed);
  assert.ok(diffDupes.has('caf\u00e9.pdf'), '不同目录 NFD/NFC 同名文件应检出重名');
  const pA = formatSmartFileParts(diffDirMixed[0], diffDupes);
  const pB = formatSmartFileParts(diffDirMixed[1], diffDupes);
  assert.equal(pA.isDuplicate, true);
  assert.equal(pA.parentDir, 'dir-a');
  assert.equal(pB.isDuplicate, true);
  assert.equal(pB.parentDir, 'dir-b');
});

console.log(`\ncheck-r275-file-label: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
