#!/usr/bin/env node
// r349 M6 白盒单测：跨平台路径规范化、本轮更改文件归并、中止保留与产物 SVG 去重。
// 覆盖：UNC (//server/share)、/ 与 C:/ 根、/proj vs /proj-2 边界、工作区外路径、
// Windows 大小写归并、Edit / MultiEdit / Write / replace_all、中止保留与 SVG 去重。
// Run: node tests/unit/check-r349-turn-changed-files.mjs
import assert from 'node:assert/strict';
import {
  normalizeWorkspaceRelPath,
  pathDedupeKey,
  extractTurnChangedFiles,
  extractTurnArtifacts,
} from '../../client/src/utils/turnChangedFiles.js';

let passed = 0;
let failed = 0;
const test = (name, fn) => {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  ✗ ${name}\n    ${err?.stack || err}`);
  }
};

console.log('r349 M6 turnChangedFiles & artifact dedupe unit tests');

test('1. Windows UNC 网络路径保留 //server/share 前缀并按边界剥 cwd', () => {
  assert.equal(
    normalizeWorkspaceRelPath('\\\\server\\share\\proj\\src\\a.js', '\\\\server\\share\\proj'),
    'src/a.js',
  );
  assert.equal(
    normalizeWorkspaceRelPath('\\\\server\\share\\other\\b.js', '\\\\server\\share\\proj'),
    '//server/share/other/b.js',
  );
});

test('2. 根目录 / 与 Windows 盘符根 C:/ 正确剥离且不剥为空串', () => {
  assert.equal(normalizeWorkspaceRelPath('/etc/app.conf', '/'), 'etc/app.conf');
  assert.equal(normalizeWorkspaceRelPath('C:\\work\\index.ts', 'C:\\'), 'work/index.ts');
  assert.equal(normalizeWorkspaceRelPath('C:/work/index.ts', 'C:/'), 'work/index.ts');
  assert.equal(normalizeWorkspaceRelPath('/', '/'), '/');
  assert.equal(normalizeWorkspaceRelPath('C:\\', 'C:\\'), 'C:/');
});

test('3. 相似前缀目录防误剥（/proj 绝不误剥 /proj-2/a.js）', () => {
  assert.equal(normalizeWorkspaceRelPath('/proj-2/a.js', '/proj'), '/proj-2/a.js');
  assert.equal(normalizeWorkspaceRelPath('/proj/a.js', '/proj'), 'a.js');
  assert.equal(normalizeWorkspaceRelPath('C:\\proj-2\\a.js', 'C:\\proj'), 'C:/proj-2/a.js');
});

test('4. 工作区外路径保留规范化绝对 POSIX 路径', () => {
  assert.equal(normalizeWorkspaceRelPath('/tmp/outside/note.ts', '/Users/demo/repo'), '/tmp/outside/note.ts');
  assert.equal(normalizeWorkspaceRelPath('D:\\external\\file.ts', 'C:\\repo'), 'D:/external/file.ts');
});

test('5. Windows 大小写归并（Edit + MultiEdit + Write + replace_all）', () => {
  const turn = {
    blocks: [
      {
        type: 'tool_use',
        toolCall: {
          id: 'e1',
          name: 'Edit',
          input: { file_path: 'C:\\Repo\\src\\App.JS', old_string: 'const a = 1;', new_string: 'const a = 2;\nconst b = 3;', replace_all: true },
          result: { isError: false, content: 'ok' },
        },
      },
      {
        type: 'tool_use',
        toolCall: {
          id: 'e2',
          name: 'MultiEdit',
          input: {
            file_path: 'c:/repo/src/app.js',
            edits: [
              { old_string: 'foo', new_string: 'bar' },
              { old_string: 'x', new_string: 'y\nz' },
            ],
          },
          result: { isError: false, content: 'ok' },
        },
      },
      {
        type: 'tool_use',
        toolCall: {
          id: 'w1',
          name: 'Write',
          input: { file_path: 'C:\\Repo\\docs\\guide.md', content: '# Title\n\nBody\n' },
          result: { isError: false, content: 'created' },
        },
      },
    ],
  };

  const files = extractTurnChangedFiles(turn, 'C:\\Repo');
  assert.equal(files.length, 2, '同一文件不同大小写应归并为 1 行');
  const app = files.find((f) => f.key === pathDedupeKey('c:/repo/src/app.js', 'C:\\Repo'));
  assert.ok(app);
  assert.equal(app.editCount, 2);
  assert.equal(app.additions, 5);
  assert.equal(app.deletions, 3);
  const guide = files.find((f) => f.relPath === 'docs/guide.md');
  assert.ok(guide);
  assert.equal(guide.additions, 3);
  assert.equal(guide.deletions, 0);
});

test('6. 中途中止或后续工具报错时，前面已成功写盘的文件依然保留', () => {
  const turn = {
    interrupted: true,
    blocks: [
      {
        type: 'tool_use',
        toolCall: {
          id: 'ok1',
          name: 'Edit',
          input: { file_path: '/ws/src/main.js', old_string: 'old', new_string: 'new' },
          result: { isError: false, content: 'Edited' },
        },
      },
      {
        type: 'tool_use',
        toolCall: {
          id: 'fail2',
          name: 'Edit',
          input: { file_path: '/ws/src/failed.js', old_string: 'a', new_string: 'b' },
          result: { isError: true, content: 'Error' },
        },
      },
      {
        type: 'tool_use',
        toolCall: {
          id: 'abort3',
          name: 'Write',
          input: { file_path: '/ws/src/aborted.js', content: 'x' },
          result: { interrupted: true },
        },
      },
    ],
  };
  const files = extractTurnChangedFiles(turn, '/ws');
  assert.equal(files.length, 1);
  assert.equal(files[0].relPath, 'src/main.js');
});

test('7. 产物条按 DELIVERABLE_EXTS 提取，且与内联媒体画廊共享路径规范化去重跳过工作区 .svg', () => {
  const turn = {
    blocks: [
      { type: 'tool_use', toolCall: { id: 'p1', name: 'Write', input: { file_path: '/ws/media/chart.png', content: 'bin' }, result: { isError: false } } },
      { type: 'tool_use', toolCall: { id: 'p2', name: 'Write', input: { file_path: '/ws/media/diagram.svg', content: '<svg/>' }, result: { isError: false } } },
      { type: 'tool_use', toolCall: { id: 'p3', name: 'Write', input: { file_path: '/ws/media/summary.md', content: '# Report' }, result: { isError: false } } },
      { type: 'tool_use', toolCall: { id: 'p4', name: 'Write', input: { file_path: '/ws/src/app.js', content: 'export {}' }, result: { isError: false } } },
      { type: 'tool_use', toolCall: { id: 'p5', name: 'Write', input: { file_path: '/ws/README.md', content: '# Meta' }, result: { isError: false } } },
    ],
  };

  // 假设 diagram.svg 已进入 r343 内联媒体画廊
  const arts = extractTurnArtifacts(turn, '/ws', ['/ws/media/diagram.svg', '/ws/media/chart.png']);
  assert.equal(arts.length, 1);
  assert.equal(arts[0].relPath, 'media/summary.md');

  // 若未内联展示，则 diagram.svg 与 summary.md 均被提取为交付产物
  const artsNoExclude = extractTurnArtifacts(turn, '/ws', []);
  assert.deepEqual(artsNoExclude.map((a) => a.relPath), ['media/diagram.svg', 'media/summary.md']);
});

console.log(`\ncheck-r349-turn-changed-files: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
