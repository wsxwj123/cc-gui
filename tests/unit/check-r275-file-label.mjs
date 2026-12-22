#!/usr/bin/env node
// r275 Phase 1: 智能文件名切分与重名父目录检测单测
// node tests/unit/check-r275-file-label.mjs
import assert from 'node:assert/strict';
import {
  SMART_FILE_EXT_RE,
  detectDuplicateBasenames,
  formatSmartFileParts,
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

console.log(`\ncheck-r275-file-label: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
