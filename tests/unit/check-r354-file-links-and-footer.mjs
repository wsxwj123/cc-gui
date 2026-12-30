#!/usr/bin/env node
// r354 M2 + M3 白盒单元测试：
// 1. P0–P8 互斥优先级裁决矩阵（含越界相对路径、真实 vs 虚构 a/b、触达唯一短名、Makefile 裸/反引号、前 500 vs 第 501 含空格）；
// 2. 三类 sourceKind 优先级与 4 步不可重入解码流水线（a%20b.md vs a b.md、%252F、%23L8、非法 %）；
// 3. 安全短名折叠、索引截断/冲突禁尾段折叠、路径欺骗含空格可见提示与同名异目录相对路径提示；
// 4. 单趟 O(L) 扫描器：SKIP_OVERLONG 含空格延续（跨 512 边界）、中文邻接、成对括号、命令替换与 1KB/4KB/8KB/16KB 线性耗时；
// 5. HAST 纯函数插件：整棵排除子树（零嵌套 <a>）、最外层块级容器 16,384 字符 / 64 处不可变预分配（含嵌套 blockquote）、StrictMode 幂等、精确末端偏移流式防抖；
// 6. authEpoch 单调版本凭证：迟到旧响应静默丢弃与本机配置变更后平滑重拉；
// 7. index.css 16 类浅/深 32 色值两两唯一性 + Mobile-first 无 .98px 四段无缝底栏断点校验。
// Run: node tests/unit/check-r354-file-links-and-footer.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import * as chatLinks from '../../client/src/utils/chatLinks.js';
import * as chatFileRefs from '../../client/src/utils/chatFileRefs.js';
import { extractTurnTouchedFiles } from '../../client/src/utils/turnChangedFiles.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const clientDir = path.join(root, 'client');
const requireCjs = createRequire(import.meta.url);

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}\n      ${String(err?.stack || err).split('\n').slice(0, 8).join('\n      ')}`);
  }
}

console.log('1. P0–P8 互斥优先级裁决表与 500 条含空格加速表边界');

await check('P0 越界相对路径、工作区外绝对路径、相邻前缀、非法行号、ADS、保留设备名与受限态全拦', () => {
  const idxFull = chatFileRefs.buildWorkspaceFileIndexEntry('/ws', ['src/a.ts', 'foo.txt', 'outside.ts'], false);
  const idxTrunc = chatFileRefs.buildWorkspaceFileIndexEntry('/ws', ['src/a.ts'], true);
  const badInputs = [
    '../outside.ts',
    'a/../../outside.ts',
    '/etc/passwd',
    '/ws2/a.ts',
    'file:///ws2/a.ts',
    'file:///outside/secret.txt',
    'foo.txt:stream',
    'foo.txt:0',
    'foo.txt:10-5',
    'CON.txt',
    'docs/a%2fb.txt',
    'javascript:alert(1)',
    'foo()',
    'arr[0]',
    '$(cat a.ts)',
    `${'dir/'.repeat(130)}a.ts`,
  ];
  for (const idx of [idxFull, idxTrunc]) {
    for (const raw of badInputs) {
      const r = chatFileRefs.evaluateFileRefCandidate(raw, {
        workspaceRoot: '/ws',
        indexEntry: idx,
        isRestricted: false,
        entryKind: 'bare',
      });
      assert.equal(r.accepted, false, `应拒绝 ${raw}`);
      assert.equal(r.rule, 'P0', `${raw} 应命中 P0，实际 ${JSON.stringify(r)}`);
    }
  }
  // 受限态即使本轮触达也命中 P0
  const touched = extractTurnTouchedFiles({
    toolCalls: [{ id: '1', name: 'Write', input: { file_path: '/ws/src/a.ts' }, result: { isError: false } }],
  }, '/ws');
  const restrictedRes = chatFileRefs.evaluateFileRefCandidate('src/a.ts', {
    workspaceRoot: '/ws',
    indexEntry: idxFull,
    turnTouchedFiles: touched,
    isRestricted: true,
    entryKind: 'bare',
  });
  assert.equal(restrictedRes.accepted, false);
  assert.equal(restrictedRes.rule, 'P0');
});

await check('P1–P8：触达优先、真实 vs 虚构 a/b、Makefile 裸/反引号、截断态降级与未收录含空格整段拒', () => {
  const idxFull = chatFileRefs.buildWorkspaceFileIndexEntry('/ws', [
    'a/b',
    'build/Makefile',
    'packages/a/index.ts',
    'packages/b/index.ts',
    'docs/my notes.md',
    'docs/Screenshot (1).png',
    'app/(auth)/page.tsx',
    'pages/[id].tsx',
  ], false);
  const idxTrunc = chatFileRefs.buildWorkspaceFileIndexEntry('/ws', [
    'docs/my notes.md',
    'docs/Screenshot (1).png',
  ], true);
  const touched = extractTurnTouchedFiles({
    toolCalls: [
      { id: 'w1', name: 'Edit', input: { file_path: '/ws/packages/b/index.ts' }, result: { isError: false } },
      { id: 'w2', name: 'Write', input: { file_path: '/ws/docs/new touched notes.md' }, result: { isError: false } },
    ],
  }, '/ws');

  // P1: 本轮触达唯一短名优先于工作区重名拒绝（且不受截断态影响）
  const rTouchedShort = chatFileRefs.evaluateFileRefCandidate('index.ts', {
    workspaceRoot: '/ws', indexEntry: idxFull, turnTouchedFiles: touched, isRestricted: false, entryKind: 'bare',
  });
  assert.equal(rTouchedShort.accepted, true);
  assert.equal(rTouchedShort.rule, 'P1');
  assert.equal(rTouchedShort.relPath, 'packages/b/index.ts');

  // P1: 截断态下本轮触达含空格路径放行
  const rTouchedSpaced = chatFileRefs.evaluateFileRefCandidate('docs/new touched notes.md', {
    workspaceRoot: '/ws', indexEntry: idxTrunc, turnTouchedFiles: touched, isRestricted: false, entryKind: 'bare',
  });
  assert.equal(rTouchedSpaced.accepted, true);
  assert.equal(rTouchedSpaced.rule, 'P1');

  // 无触达时重名短名拒绝
  const rDup = chatFileRefs.evaluateFileRefCandidate('index.ts', {
    workspaceRoot: '/ws', indexEntry: idxFull, turnTouchedFiles: [], isRestricted: false, entryKind: 'bare',
  });
  assert.equal(rDup.accepted, false);

  // P2: 真实存在的无扩展名文件 a/b 放行；虚构 x/y 命中 P7 拒绝
  const rRealNoExt = chatFileRefs.evaluateFileRefCandidate('a/b', {
    workspaceRoot: '/ws', indexEntry: idxFull, isRestricted: false, entryKind: 'bare',
  });
  assert.equal(rRealNoExt.accepted, true);
  assert.equal(rRealNoExt.rule, 'P2');
  const rFakeNoExt = chatFileRefs.evaluateFileRefCandidate('x/y', {
    workspaceRoot: '/ws', indexEntry: idxFull, isRestricted: false, entryKind: 'bare',
  });
  assert.equal(rFakeNoExt.accepted, false);
  assert.equal(rFakeNoExt.rule, 'P7');

  // P4: Makefile 裸文本拒绝（P7），反引号放行指向 build/Makefile（P4）
  const rMakeBare = chatFileRefs.evaluateFileRefCandidate('Makefile', {
    workspaceRoot: '/ws', indexEntry: idxFull, isRestricted: false, entryKind: 'bare',
  });
  assert.equal(rMakeBare.accepted, false);
  assert.equal(rMakeBare.rule, 'P7');
  const rMakeCode = chatFileRefs.evaluateFileRefCandidate('Makefile', {
    workspaceRoot: '/ws', indexEntry: idxFull, isRestricted: false, entryKind: 'code',
  });
  assert.equal(rMakeCode.accepted, true);
  assert.equal(rMakeCode.rule, 'P4');
  assert.equal(rMakeCode.relPath, 'build/Makefile');

  // P4: 成对括号路径与唯一含空格短名 Screenshot (1).png
  const rShot = chatFileRefs.evaluateFileRefCandidate('Screenshot (1).png', {
    workspaceRoot: '/ws', indexEntry: idxFull, isRestricted: false, entryKind: 'bare',
  });
  assert.equal(rShot.accepted, true);
  assert.equal(rShot.rule, 'P4');
  assert.equal(rShot.relPath, 'docs/Screenshot (1).png');

  // P3: 截断态无斜杠短名一律拒绝
  const rTruncShort = chatFileRefs.evaluateFileRefCandidate('Screenshot (1).png', {
    workspaceRoot: '/ws', indexEntry: idxTrunc, isRestricted: false, entryKind: 'bare',
  });
  assert.equal(rTruncShort.accepted, false);
  assert.equal(rTruncShort.rule, 'P3');

  // P5: 截断态未收录无空格显式路径降级放行
  const rTruncExplicit = chatFileRefs.evaluateFileRefCandidate('src/deep/new.ts', {
    workspaceRoot: '/ws', indexEntry: idxTrunc, isRestricted: false, entryKind: 'bare',
  });
  assert.equal(rTruncExplicit.accepted, true);
  assert.equal(rTruncExplicit.rule, 'P5');

  // P6: 截断态未收录含空格路径整体拒绝
  const rTruncSpaced = chatFileRefs.evaluateFileRefCandidate('/ws/my notes.md', {
    workspaceRoot: '/ws', indexEntry: idxTrunc, isRestricted: false, entryKind: 'bare',
  });
  assert.equal(rTruncSpaced.accepted, false);
  assert.equal(rTruncSpaced.rule, 'P6');
});

await check('前 500 vs 第 501 条含空格根目录唯一短名与显式路径（裸文本/反引号/触达三对照）', () => {
  const files = [];
  for (let i = 1; i <= 600; i += 1) {
    files.push(`f${String(i).padStart(4, '0')} notes.md`);
  }
  const idx = chatFileRefs.buildWorkspaceFileIndexEntry('/ws', files, false);
  assert.equal(idx.bareSpacedExactSet.size, 500);
  assert.equal(idx.bareSpacedExactSet.has('f0500 notes.md'), true);
  assert.equal(idx.bareSpacedExactSet.has('f0501 notes.md'), false);

  // 第 500 条裸文本放行（P4）
  const r500 = chatFileRefs.evaluateFileRefCandidate('f0500 notes.md', {
    workspaceRoot: '/ws', indexEntry: idx, isRestricted: false, entryKind: 'bare',
  });
  assert.equal(r500.accepted, true);
  assert.equal(r500.rule, 'P4');

  // 第 501 条未触达裸文本拒绝（P6），扫描器也整段保持纯文本绝不点亮 notes.md
  const r501Bare = chatFileRefs.evaluateFileRefCandidate('f0501 notes.md', {
    workspaceRoot: '/ws', indexEntry: idx, isRestricted: false, entryKind: 'bare',
  });
  assert.equal(r501Bare.accepted, false);
  assert.equal(r501Bare.rule, 'P6');
  const scan501 = chatFileRefs.scanBareFileRefs('请看 f0500 notes.md 和 f0501 notes.md', {
    workspaceRoot: '/ws', indexEntry: idx, isRestricted: false,
  });
  assert.equal(scan501.matchCount, 1);
  assert.equal(scan501.segments.find((s) => s.kind === 'file')?.relPath, 'f0500 notes.md');

  // 第 501 条反引号不受 500 限制 → 放行（P4）
  const r501Code = chatFileRefs.evaluateFileRefCandidate('f0501 notes.md', {
    workspaceRoot: '/ws', indexEntry: idx, isRestricted: false, entryKind: 'code',
  });
  assert.equal(r501Code.accepted, true);
  assert.equal(r501Code.rule, 'P4');

  // 第 501 条本轮触达后裸文本同样放行（P1）
  const touched501 = extractTurnTouchedFiles({
    toolCalls: [{ id: 't501', name: 'Read', input: { file_path: '/ws/f0501 notes.md' }, result: { isError: false } }],
  }, '/ws');
  const scan501Touched = chatFileRefs.scanBareFileRefs('请看 f0501 notes.md', {
    workspaceRoot: '/ws', indexEntry: idx, turnTouchedFiles: touched501, isRestricted: false,
  });
  assert.equal(scan501Touched.matchCount, 1);
  assert.equal(scan501Touched.segments.find((s) => s.kind === 'file')?.rule, 'P1');
});

console.log('\n2. 三类编码来源、4 步不可重入流水线、短名折叠与欺骗提示');

await check('4 步流水线与同名编码隔离：a%20b.md vs a b.md、反引号 file://、%252F、%23L8、非法 %', () => {
  // file:// 在反引号内优先归 raw-uri
  assert.equal(chatLinks.determinePathSourceKind('file:///ws/docs/a%20b.md', 'fs-literal'), 'raw-uri');
  const idx = chatFileRefs.buildWorkspaceFileIndexEntry('/ws', [
    'docs/a%20b.md',
    'docs/a b.md',
    'docs/a%2Fb.md',
    'docs/note#L8.md',
  ], false);

  const rUriCode = chatFileRefs.evaluateFileRefCandidate('file:///ws/docs/a%20b.md', {
    workspaceRoot: '/ws', indexEntry: idx, isRestricted: false, entryKind: 'code',
  });
  assert.equal(rUriCode.accepted, true);
  assert.equal(rUriCode.relPath, 'docs/a b.md');

  // fs-literal 0 次解码隔离
  const rLitPct = chatFileRefs.evaluateFileRefCandidate('docs/a%20b.md', {
    workspaceRoot: '/ws', indexEntry: idx, isRestricted: false, entryKind: 'bare',
  });
  assert.equal(rLitPct.accepted, true);
  assert.equal(rLitPct.relPath, 'docs/a%20b.md');
  const rLitSpace = chatFileRefs.evaluateFileRefCandidate('docs/a b.md', {
    workspaceRoot: '/ws', indexEntry: idx, isRestricted: false, entryKind: 'bare',
  });
  assert.equal(rLitSpace.accepted, true);
  assert.equal(rLitSpace.relPath, 'docs/a b.md');

  // %252F 不被步骤 ① 误拒也不二次解为 /
  const cDouble = chatLinks.classifyMarkdownHref('./docs/a%252Fb.md');
  assert.equal(cDouble.kind, 'local-file');
  assert.equal(cDouble.filePath, './docs/a%2Fb.md');
  const dDouble = chatLinks.formatFileLinkDisplay({
    rawLabel: 'docs/a%252Fb.md',
    resolvedRelPath: 'docs/a%2Fb.md',
    indexEntry: idx,
    workspaceRoot: '/ws',
  });
  assert.equal(dDouble.folded, true);
  assert.equal(dDouble.displayText, 'a%2Fb.md');

  // %23L8 非字面 #，不被二次剥离行号
  const cHash = chatLinks.classifyMarkdownHref('./docs/note%23L8.md');
  assert.equal(cHash.kind, 'local-file');
  assert.equal(cHash.filePath, './docs/note#L8.md');
  assert.equal(cHash.startLine, null);
  assert.equal(cHash.hasLineFragment, false);

  // 非法 % 不崩溃
  const cBadPct = chatLinks.classifyMarkdownHref('./docs/100%ZZ.md');
  assert.equal(cBadPct.kind, 'local-file');
  assert.equal(cBadPct.filePath, './docs/100%ZZ.md');
});

await check('安全折叠、尾段冲突保护、普通含 / 标题与路径型欺骗可见提示', () => {
  const idxNoConflict = chatFileRefs.buildWorkspaceFileIndexEntry('/ws', ['other/src/App.jsx', 'docs/arch.md', '.env'], false);
  const idxConflict = chatFileRefs.buildWorkspaceFileIndexEntry('/ws', ['src/App.jsx', 'other/src/App.jsx', '.env'], false);
  const idxTrunc = chatFileRefs.buildWorkspaceFileIndexEntry('/ws', ['other/src/App.jsx'], true);

  // 普通含 / 概念标题：不折叠、无欺骗提示
  const dTitle = chatLinks.formatFileLinkDisplay({
    rawLabel: '前端/后端架构',
    resolvedRelPath: 'docs/arch.md',
    indexEntry: idxNoConflict,
    workspaceRoot: '/ws',
  });
  assert.equal(dTitle.folded, false);
  assert.equal(dTitle.isSpoof, false);
  assert.equal(dTitle.targetHint, '');

  // 含空格路径欺骗：[docs/my notes.md](./.env) → 提示 .env
  const dSpoofSpace = chatLinks.formatFileLinkDisplay({
    rawLabel: 'docs/my notes.md',
    resolvedRelPath: '.env',
    indexEntry: idxNoConflict,
    workspaceRoot: '/ws',
  });
  assert.equal(dSpoofSpace.folded, false);
  assert.equal(dSpoofSpace.isSpoof, true);
  assert.equal(dSpoofSpace.targetHint, '.env');

  // 完整无冲突允许受控尾段折叠
  const dTailOk = chatLinks.formatFileLinkDisplay({
    rawLabel: 'src/App.jsx',
    resolvedRelPath: 'other/src/App.jsx',
    resolvedAbsPath: '/ws/other/src/App.jsx',
    indexEntry: idxNoConflict,
    workspaceRoot: '/ws',
  });
  assert.equal(dTailOk.folded, true);
  assert.equal(dTailOk.displayText, 'App.jsx');

  // 冲突或截断态禁止尾段折叠并展示相对路径提示 other/src/App.jsx
  for (const idx of [idxConflict, idxTrunc, null]) {
    const dTailBlocked = chatLinks.formatFileLinkDisplay({
      rawLabel: 'src/App.jsx',
      resolvedRelPath: 'other/src/App.jsx',
      resolvedAbsPath: '/ws/other/src/App.jsx',
      indexEntry: idx,
      workspaceRoot: '/ws',
    });
    assert.equal(dTailBlocked.folded, false);
    assert.equal(dTailBlocked.isSpoof, true);
    assert.equal(dTailBlocked.targetHint, 'other/src/App.jsx');
  }
});

console.log('\n3. 单趟 O(L) 扫描器、SKIP_OVERLONG、中文邻接与线性耗时');

await check('中文邻接、成对括号、外层括号、命令替换、未收录含空格整段拒与 SKIP_OVERLONG 跨 512 边界', () => {
  const idx = chatFileRefs.buildWorkspaceFileIndexEntry('/ws', [
    '资料/报告.md',
    'docs/a.md',
    'docs/b.md',
    'docs/v1.2 notes.md',
    'app/(auth)/page.tsx',
    'pages/[id].tsx',
    'notes.md',
    'a.ts',
  ], false);

  const s1 = chatFileRefs.scanBareFileRefs('查看资料/报告.md即可，请打开docs/a.md和docs/b.md，以及(见 docs/a.md)和docs/v1.2 notes.md、app/(auth)/page.tsx、pages/[id].tsx', {
    workspaceRoot: '/ws', indexEntry: idx, isRestricted: false,
  });
  const got1 = s1.segments.filter((x) => x.kind === 'file').map((x) => x.relPath);
  assert.deepEqual(got1, [
    '资料/报告.md',
    'docs/a.md',
    'docs/b.md',
    'docs/a.md',
    'docs/v1.2 notes.md',
    'app/(auth)/page.tsx',
    'pages/[id].tsx',
  ]);

  // 孤立 `/` 分隔两个路径（B08 回归）：不得将后面路径吞入 `/`
  const idxDup = chatFileRefs.buildWorkspaceFileIndexEntry('/ws', ['packages/a/index.ts', 'packages/b/index.ts'], false);
  const sSlashSep = chatFileRefs.scanBareFileRefs('同名文件：packages/a/index.ts / packages/b/index.ts', {
    workspaceRoot: '/ws', indexEntry: idxDup, isRestricted: false,
  });
  assert.deepEqual(
    sSlashSep.segments.filter((x) => x.kind === 'file').map((x) => x.relPath),
    ['packages/a/index.ts', 'packages/b/index.ts'],
  );

  // Git core.quotepath=true 八进制引号中文路径解包回归（B09）
  const idxQuoted = chatFileRefs.buildWorkspaceFileIndexEntry('/ws', [
    '"\\350\\265\\204\\346\\226\\231/\\346\\212\\245\\345\\221\\212.md"',
  ], false);
  assert.equal(idxQuoted.relPathExactMap.get('资料/报告.md'), '资料/报告.md');
  const sQuoted = chatFileRefs.scanBareFileRefs('查看资料/报告.md即可', {
    workspaceRoot: '/ws', indexEntry: idxQuoted, isRestricted: false,
  });
  assert.deepEqual(
    sQuoted.segments.filter((x) => x.kind === 'file').map((x) => x.relPath),
    ['资料/报告.md'],
  );

  // SKIP_OVERLONG: 513 字符 + 空格 + 工作区唯一 notes.md，必须整体跳过绝不点亮 notes.md
  const overlongText = `${'dir/'.repeat(128)}x notes.md`;
  assert.ok(overlongText.indexOf(' ') > 512);
  const sOver = chatFileRefs.scanBareFileRefs(overlongText, {
    workspaceRoot: '/ws', indexEntry: idx, isRestricted: false,
  });
  assert.equal(sOver.matchCount, 0, '跨 512 边界含空格尾段 notes.md 绝不得被二次点亮');

  // 命令结构 ./test.sh a.ts:5 与命令替换 $(cat a.ts) 零局部子串点亮
  const sCmd = chatFileRefs.scanBareFileRefs('运行 ./test.sh a.ts:5 和 $(cat a.ts) 以及 foo.txt:stream foo.txt:0 foo.txt:10-5 ../outside.ts a/../../outside.ts', {
    workspaceRoot: '/ws', indexEntry: idx, isRestricted: false,
  });
  assert.equal(sCmd.matchCount, 0, `非法/命令片段不得点亮任何子串，实际 ${JSON.stringify(sCmd.segments.filter((x) => x.kind === 'file'))}`);

  // 截断态未收录 /ws/my notes.md 整段拒绝绝不截断成 /ws/my
  const idxTrunc = chatFileRefs.buildWorkspaceFileIndexEntry('/ws', ['docs/a.md'], true);
  const sTruncSpaced = chatFileRefs.scanBareFileRefs('读取 /ws/my notes.md 失败', {
    workspaceRoot: '/ws', indexEntry: idxTrunc, isRestricted: false,
  });
  assert.equal(sTruncSpaced.matchCount, 0);
});

await check('单趟扫描 1KB / 4KB / 8KB / 16KB 阶梯线性耗时无指数回溯', () => {
  const idx = chatFileRefs.buildWorkspaceFileIndexEntry('/ws', ['src/app.ts', 'docs/my notes.md'], false);
  const unit = '请检查 src/app.ts 与 docs/my notes.md 以及一些普通英文 words (not-a-path) and a/b/c/d 重复文本。';
  const times = [];
  for (const sizeKb of [1, 4, 8, 16]) {
    const targetLen = sizeKb * 1024;
    const text = unit.repeat(Math.ceil(targetLen / unit.length)).slice(0, targetLen);
    const t0 = performance.now();
    chatFileRefs.scanBareFileRefs(text, { workspaceRoot: '/ws', indexEntry: idx, isRestricted: false });
    times.push(performance.now() - t0);
  }
  // 16KB 单趟扫描必须在 80ms 内完成（通常 < 5ms），验证无回溯灾难
  assert.ok(times[3] < 80, `16KB 扫描耗时应 < 80ms，实际 ${times.map((x) => x.toFixed(2)).join(' / ')}ms`);
});

console.log('\n4. HAST 纯函数预分配：排除子树、嵌套块 64 处 / 16,384 字符熔断、幂等性与精确末端防抖');

await check('MarkdownRenderer SSR 真渲染：零嵌套 <a>、嵌套 blockquote 严格 64 处、16,384 字符熔断、精确末端防抖与 StrictMode 幂等', async () => {
  let esbuild;
  try {
    esbuild = requireCjs(path.join(clientDir, 'node_modules/esbuild'));
    requireCjs(path.join(clientDir, 'node_modules/react-dom/server'));
  } catch {
    console.log('    (跳过 SSR 渲染验证：未安装 client/node_modules)');
    return;
  }

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r354-md-'));
  try {
    const entry = path.join(work, 'entry.jsx');
    const src = (p) => JSON.stringify(path.join(clientDir, 'src', p));
    fs.writeFileSync(entry, [
      "import React, { StrictMode } from 'react';",
      "import { renderToStaticMarkup } from 'react-dom/server';",
      `import { MarkdownRenderer, createRehypeAnnotateBareFileRefs } from ${src('components/MarkdownRenderer.jsx')};`,
      `import { ChatWorkspaceContext } from ${src('components/ChatLinkPopover.jsx')};`,
      `import { buildWorkspaceFileIndexEntry } from ${src('utils/chatFileRefs.js')};`,
      'export { buildWorkspaceFileIndexEntry, createRehypeAnnotateBareFileRefs };',
      'export function renderMd(content, { workspaceRoot, indexEntry, isRestricted = false, isStreaming = false, strict = false } = {}) {',
      '  const ctxVal = { workspaceRoot, baseDir: "", workspaceIndex: indexEntry, isRestricted, authEpoch: 1 };',
      '  const inner = React.createElement(ChatWorkspaceContext.Provider, { value: ctxVal }, React.createElement(MarkdownRenderer, { content, isStreaming }));',
      '  return renderToStaticMarkup(strict ? React.createElement(StrictMode, null, inner) : inner);',
      '}',
    ].join('\n'));

    await esbuild.build({
      entryPoints: [entry], bundle: true, format: 'cjs', platform: 'node', outfile: path.join(work, 'bundle.cjs'), jsx: 'automatic',
      nodePaths: [path.join(clientDir, 'node_modules')], logLevel: 'silent',
      loader: { '.js': 'jsx', '.css': 'empty', '.woff': 'empty', '.woff2': 'empty', '.ttf': 'empty', '.svg': 'empty', '.png': 'empty' },
    });
    const mod = requireCjs(path.join(work, 'bundle.cjs'));
    const idx = mod.buildWorkspaceFileIndexEntry('/ws', ['src/a.ts', 'docs/a.md', '.env'], false);

    // 4.1 外部链接内嵌格式与代码块/公式零嵌套 <a>
    const nestedMd = [
      '外部链接：[**src/a.ts**](https://example.com) 与 [_docs/a.md_](https://example.com) 与 [`src/a.ts`](https://example.com)',
      '',
      '```ts',
      'src/a.ts',
      '```',
      '',
      '公式 $x + src/a.ts$',
    ].join('\n');
    const htmlNested = mod.renderMd(nestedMd, { workspaceRoot: '/ws', indexEntry: idx });
    assert.equal((htmlNested.match(/data-link-kind="local-file"/g) || []).length, 0, '排除子树内不得生成本地文件链接');
    assert.equal((htmlNested.match(/<a\b[^>]*>(?:(?!<\/a>)[\s\S])*?<a\b/g) || []).length, 0, '严禁嵌套 <a>');

    // 4.2 同一 blockquote 内嵌套两个各 35 处路径的子段落 → 严格仅前 64 处渲染为链接（第 2 段后 6 处纯文本）
    const p35 = Array.from({ length: 35 }, () => 'src/a.ts').join(' ');
    const bqMd = `> ${p35}\n>\n> ${p35}`;
    const htmlBq1 = mod.renderMd(bqMd, { workspaceRoot: '/ws', indexEntry: idx });
    const htmlBqStrict = mod.renderMd(bqMd, { workspaceRoot: '/ws', indexEntry: idx, strict: true });
    assert.equal((htmlBq1.match(/data-link-kind="local-file"/g) || []).length, 64, '嵌套 blockquote 两段合计应严格上限 64 处');
    assert.equal(htmlBq1, htmlBqStrict, 'StrictMode 与普通渲染必须 100% 幂等');

    // 4.3 混合格式段落（普通 35 + 加粗 25 + 斜体 10 = 70 处）严格仅前 64 处
    const mixedMd = `${Array.from({ length: 35 }, () => 'src/a.ts').join(' ')} **${Array.from({ length: 25 }, () => 'src/a.ts').join(' ')}** *${Array.from({ length: 10 }, () => 'src/a.ts').join(' ')}*`;
    const htmlMixed = mod.renderMd(mixedMd, { workspaceRoot: '/ws', indexEntry: idx });
    assert.equal((htmlMixed.match(/data-link-kind="local-file"/g) || []).length, 64, '混合格式同段上限应严格 64 处');

    // 4.4 累计超 16,384 字符的嵌套 blockquote 整块保持纯文本
    const pad9k = 'a'.repeat(9000);
    const hugeBqMd = `> src/a.ts ${pad9k}\n>\n> src/a.ts ${pad9k}`;
    const htmlHugeBq = mod.renderMd(hugeBqMd, { workspaceRoot: '/ws', indexEntry: idx });
    assert.equal((htmlHugeBq.match(/data-link-kind="local-file"/g) || []).length, 0, '超 16,384 字符引用块应整块保持纯文本');

    // 4.5 精确末端偏移流式防抖：
    // - 末尾未闭合 `请看 src/a.ts` 在首帧流式保持纯文本（等待 150ms 防抖）；
    // - 末尾已闭合 `请看 **docs/a.md**` 首帧立即渲染为链接（end.offset = len - 2 < len）；
    // - 末尾为外链 `请看 docs/a.md [link](https://example.com)` 前序 docs/a.md 首帧立即渲染为链接。
    const htmlStreamUnclosed = mod.renderMd('请看 src/a.ts', { workspaceRoot: '/ws', indexEntry: idx, isStreaming: true });
    assert.equal((htmlStreamUnclosed.match(/data-link-kind="local-file"/g) || []).length, 0, '流式末尾未闭合路径首帧应防抖暂按纯文本');

    const htmlStreamBoldClosed = mod.renderMd('请看 **docs/a.md**', { workspaceRoot: '/ws', indexEntry: idx, isStreaming: true });
    assert.equal((htmlStreamBoldClosed.match(/data-link-kind="local-file"/g) || []).length, 1, '已由 ** 闭合的尾部路径应零防抖立即渲染');

    const htmlStreamAfterLink = mod.renderMd('请看 docs/a.md [外链](https://example.com)', { workspaceRoot: '/ws', indexEntry: idx, isStreaming: true });
    assert.equal((htmlStreamAfterLink.match(/data-link-kind="local-file"/g) || []).length, 1, '末尾为外链时前序路径应零防抖立即渲染');

    // 4.6 5 类代码微标为空 <span aria-hidden="true" data-file-badge="TS" />，无真实字母文本节点；且首字符与图标同包于 whitespace-nowrap 防窄屏孤立断行
    const htmlTs = mod.renderMd('查看 src/a.ts', { workspaceRoot: '/ws', indexEntry: idx });
    assert.ok(htmlTs.includes('data-file-badge="TS"'), 'TS 链接应带 data-file-badge="TS"');
    assert.ok(htmlTs.includes('<span class="whitespace-nowrap"><span aria-hidden="true" data-file-badge="TS" data-file-tone="ts" class="cgui-file-link-badge cgui-file-badge"></span>a</span>.ts'), 'TS 缩写微标应与首字 a 捆绑在 whitespace-nowrap 内且零脏字符');

    // 4.7 安全审计 R1 回归：
    // (a) 富文本内联格式欺骗链接保留原格式且仍显示 data-file-target-hint="1" 真实目标提示
    const idxSpoofRich = mod.buildWorkspaceFileIndexEntry('/ws', ['client/src/App.jsx', 'src/App.jsx', 'other/src/App.jsx', 'docs/my notes.md', '.env'], false);
    const richSpoofMd = [
      '[**client/src/App.jsx**](./.env)',
      '[*docs/my notes.md*](./.env)',
      '[`client/src/App.jsx`](./.env)',
      '[**src/App.jsx**](/ws/other/src/App.jsx)',
    ].join('\n\n');
    const htmlRichSpoof = mod.renderMd(richSpoofMd, { workspaceRoot: '/ws', indexEntry: idxSpoofRich });
    assert.equal((htmlRichSpoof.match(/data-file-target-hint="1"/g) || []).length, 4, '全部 4 种富格式欺骗链接均须渲染真实目标提示');
    assert.match(htmlRichSpoof, /<strong[^>]*>client\/src\/App\.jsx<\/strong>/, '加粗欺骗标签应保留 <strong> 格式不强行折叠');
    assert.match(htmlRichSpoof, /<em[^>]*>docs\/my notes\.md<\/em>/, '斜体欺骗标签应保留 <em> 格式不强行折叠');
    assert.ok(htmlRichSpoof.includes(' → .env'), '应展示真实目标 → .env');
    assert.ok(htmlRichSpoof.includes(' → other/src/App.jsx'), '同名异目录欺骗应展示目录区分提示 → other/src/App.jsx');

    // (b) 未知 scheme:数字（ms-msdt:123 / vscode:123 / slack:123）不得渲染为 <a>；
    // 全部 local-file <a> 的 href 均统一收口为 #cgui-file（绝不直出协议、根路径或 ./api/... 相对接口路径防右键同源 GET）
    const htmlSchemes = mod.renderMd(
      '[x](ms-msdt:123) [y](vscode:123) [z](slack:123) [m](Makefile:12) [r](README.md:120) [f](file:///ws/src/a.ts) [abs](/ws/src/a.ts) [api1](./api/files/read?path=/etc/passwd&raw=1) [api2](api/diagnostics/local)',
      { workspaceRoot: '/ws', indexEntry: idx },
    );
    assert.ok(!/href="ms-msdt:/i.test(htmlSchemes) && !/href="vscode:/i.test(htmlSchemes) && !/href="slack:/i.test(htmlSchemes), '未知 scheme:数字不得生成带协议 href 的 <a>');
    assert.ok(!/href="file:\/\//i.test(htmlSchemes), 'local-file <a> 的 href 不得直出 file:// 原始协议');
    assert.ok(!/href="(?:Makefile|README\.md):/i.test(htmlSchemes), '带冒号行号的 local-file <a> 不得直出 scheme:数字 形态 href');
    assert.ok(!/href="\/ws\//i.test(htmlSchemes), '根相对绝对路径 local-file <a> 的 href 须降级为 #cgui-file');
    assert.ok(!/href="\.?\/?api\//i.test(htmlSchemes), '相对路径 local-file <a> 的 href 须降级为 #cgui-file，防右键同源 GET /api/*');
    const localHrefMatches = [...htmlSchemes.matchAll(/<a href="([^"]+)"[^>]*data-link-kind="local-file"/g)].map((m) => m[1]);
    assert.equal(localHrefMatches.length, 6, '应产出 6 个 local-file 锚点');
    assert.ok(localHrefMatches.every((h) => h === '#cgui-file'), `全部 local-file 锚点 href 须统一为 #cgui-file，实际 ${JSON.stringify(localHrefMatches)}`);

    // (c) blockquote 与无序列表流式尾叶防抖（跳过 remark-rehype 合成的无 position 空白节点）
    const htmlStreamBq = mod.renderMd('> 请看 src/a.ts', { workspaceRoot: '/ws', indexEntry: idx, isStreaming: true });
    assert.equal((htmlStreamBq.match(/data-link-kind="local-file"/g) || []).length, 0, '引用块末尾未闭合路径首帧应受 150ms 防抖保护');
    const htmlStreamLi = mod.renderMd('- 请看 src/a.ts', { workspaceRoot: '/ws', indexEntry: idx, isStreaming: true });
    assert.equal((htmlStreamLi.match(/data-link-kind="local-file"/g) || []).length, 0, '列表项末尾未闭合路径首帧应受 150ms 防抖保护');
    const htmlStreamBqClosed = mod.renderMd('> 请看 **src/a.ts**', { workspaceRoot: '/ws', indexEntry: idx, isStreaming: true });
    assert.equal((htmlStreamBqClosed.match(/data-link-kind="local-file"/g) || []).length, 1, '引用块末尾已闭合路径应零防抖立即点亮');
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

console.log('\n5. authEpoch 单调版本隔离（迟到旧响应丢弃 + 本机配置变更平滑重拉）');

await check('受限前发出的慢响应在切受限再回本机后迟到抵达时被静默丢弃，不覆写新索引', async () => {
  chatFileRefs._resetWorkspaceFileIndexForTest({ allowLocal: false });
  // 未确认态：零请求
  let fetchCount = 0;
  const unconfirmed = await chatFileRefs.refreshWorkspaceFileIndex('/ws', {
    fetchFn: async () => { fetchCount += 1; return { ok: true, json: async () => ({ files: ['a.ts'], truncated: false }) }; },
  });
  assert.equal(fetchCount, 0);
  assert.equal(unconfirmed.status, 'idle');

  // 切到本机态（epoch 1）并发起一个慢请求
  chatFileRefs.syncWorkspaceIndexAuthState({ resolved: true, isLocal: true, viaTunnel: false, accessProfile: 'local-a' });
  const ep1 = chatFileRefs.getWorkspaceAuthEpoch();
  let resolveSlowFetch;
  const slowPromise = chatFileRefs.refreshWorkspaceFileIndex('/ws', {
    fetchFn: () => new Promise((resolve) => { resolveSlowFetch = resolve; }),
  });

  // 切到受限态（epoch 2）
  chatFileRefs.syncWorkspaceIndexAuthState({ resolved: true, isLocal: false, viaTunnel: true, accessProfile: 'remote' });
  assert.ok(chatFileRefs.getWorkspaceAuthEpoch() > ep1);
  assert.equal(chatFileRefs.getWorkspaceFileIndexSnapshot('/ws'), null);

  // 重回本机态（epoch 3）并立即拿到新索引
  chatFileRefs.syncWorkspaceIndexAuthState({ resolved: true, isLocal: true, viaTunnel: false, accessProfile: 'local-b' });
  const fresh = await chatFileRefs.refreshWorkspaceFileIndex('/ws', {
    fetchFn: async () => ({ ok: true, json: async () => ({ files: ['fresh.ts'], truncated: false }) }),
  });
  assert.deepEqual(fresh.files, ['fresh.ts']);

  // 此时旧的 epoch 1 慢请求才迟到抵达：必须被静默丢弃！
  resolveSlowFetch({ ok: true, json: async () => ({ files: ['stale-poison.ts'], truncated: false }) });
  const staleResult = await slowPromise;
  assert.equal(staleResult, null, '迟到旧 epoch 响应必须返回 null 被丢弃');
  assert.deepEqual(chatFileRefs.getWorkspaceFileIndexSnapshot('/ws')?.files, ['fresh.ts'], '绝不得覆写新索引');

  // 本机配置项变更（accessProfile 变更但仍为本机）→ 递增 epoch、清空旧缓存，允许平滑重拉
  const epBefore = chatFileRefs.getWorkspaceAuthEpoch();
  chatFileRefs.syncWorkspaceIndexAuthState({ resolved: true, isLocal: true, viaTunnel: false, accessProfile: 'local-c' });
  assert.equal(chatFileRefs.getWorkspaceAuthEpoch(), epBefore + 1);
  assert.equal(chatFileRefs.getWorkspaceFileIndexSnapshot('/ws'), null);
  const reloaded = await chatFileRefs.refreshWorkspaceFileIndex('/ws', {
    fetchFn: async () => ({ ok: true, json: async () => ({ files: ['reloaded.ts'], truncated: false }) }),
  });
  assert.deepEqual(reloaded.files, ['reloaded.ts']);
  chatFileRefs._resetWorkspaceFileIndexForTest({ allowLocal: false });
});

console.log('\n6. CSS 16 类 32 语义色两两唯一性与 Mobile-first 无 .98px 底栏断点守卫');

await check('index.css 16 类文件色板浅/深各 16 色互不重复 + 四段无缝容器查询无 .98px 缝隙', () => {
  const css = fs.readFileSync(path.join(root, 'client/src/index.css'), 'utf8');
  const tones = ['html', 'js', 'ts', 'jsx', 'py', 'rs', 'css', 'json', 'md', 'docx', 'xlsx', 'pdf', 'img', 'vid', 'sh', 'txt'];

  const lightColors = [];
  const darkColors = [];
  const darkStart = css.indexOf(':root[data-theme="dark"],');
  assert.ok(darkStart > 0);
  const lightBlock = css.slice(0, darkStart);
  const darkBlock = css.slice(darkStart, css.indexOf('\n}\n', darkStart) + 3);

  for (const t of tones) {
    const re = new RegExp(`--cgui-ft-${t}:\\s*(#[0-9A-Fa-f]{6});`);
    const lm = re.exec(lightBlock);
    const dm = re.exec(darkBlock);
    assert.ok(lm, `浅色缺少 --cgui-ft-${t}`);
    assert.ok(dm, `深色缺少 --cgui-ft-${t}`);
    lightColors.push(lm[1].toUpperCase());
    darkColors.push(dm[1].toUpperCase());
  }
  assert.equal(new Set(lightColors).size, 16, '浅色 16 类色值必须两两唯一');
  assert.equal(new Set(darkColors).size, 16, '深色 16 类色值必须两两唯一');
  assert.equal(new Set([...lightColors, ...darkColors]).size, 32, '浅/深 32 色值必须两两唯一');

  // Mobile-first 四段无缝容器查询校验（零 .98px 缝隙）
  const footerSection = css.slice(css.indexOf('.cgui-turn-footer-scope'));
  assert.ok(footerSection.includes('container-name: turn-footer;'));
  assert.ok(footerSection.includes('@container turn-footer (min-width: 260px)'));
  assert.ok(footerSection.includes('@container turn-footer (min-width: 320px)'));
  assert.ok(footerSection.includes('@container turn-footer (min-width: 580px)'));
  assert.ok(!/\.98px|\.99px|@container[^{]*max-width/.test(footerSection), '底栏容器查询必须采用 Mobile-first min-width，严禁 max-width 查询或 .98px 缝隙');
});

console.log('\n7. 安全审计 R1 与视觉 R1 回归守卫');

await check('未知 scheme:数字拦截、非法 #L0/#L99999999/#L10-L5/#notaline P0 拒绝、SKIP_OVERLONG 含斜杠尾段与 O(N) 保留名检测', () => {
  const idx = chatFileRefs.buildWorkspaceFileIndexEntry('/ws', [
    'src/a.ts',
    'docs/note#L8.md',
    'folder/notes.md',
    'my folder/notes.md',
    'notes.md',
  ], false);

  // 1) 未知 scheme:数字一律归类 forbidden-protocol；白名单惯例文件 Makefile:12 与带点文件名 README.md:120 放行
  for (const badScheme of ['ms-msdt:123', 'vscode:123', 'slack:123', 'custom-app:42']) {
    const res = chatLinks.classifyMarkdownHref(badScheme);
    assert.equal(res.kind, 'blocked', `${badScheme} 必须被拦截`);
    assert.equal(res.reason, 'forbidden-protocol', `${badScheme} 拦截原因应为 forbidden-protocol`);
  }
  assert.equal(chatLinks.classifyMarkdownHref('Makefile:12').kind, 'local-file');
  assert.equal(chatLinks.classifyMarkdownHref('Dockerfile:5').kind, 'local-file');
  assert.equal(chatLinks.classifyMarkdownHref('README.md:120').kind, 'local-file');
  assert.equal(chatLinks.classifyMarkdownHref('src/a.ts#L9999').kind, 'local-file');
  assert.equal(chatLinks.classifyMarkdownHref('docs/guide.md#section-1').kind, 'local-file');

  // 2) 非法 #L 行号与裸文本/反引号未知 #fragment 严格 P0 拒绝（不吞入 docFragment，也不退回点亮前缀）
  assert.equal(chatLinks.parseLineFragment('#L0')?.invalid, true);
  assert.equal(chatLinks.parseLineFragment('#L99999999')?.invalid, true);
  assert.equal(chatLinks.parseLineFragment('#L10-L5')?.invalid, true);
  assert.equal(chatLinks.parseLineFragment('#10-5')?.invalid, true);
  assert.equal(chatLinks.parseLineFragment('#L10-L20')?.startLine, 10);
  assert.equal(chatLinks.parseLineFragment('#L9999')?.startLine, 9999);
  assert.equal(chatLinks.parseLineFragment('#section-1'), null);

  for (const badRef of [
    'src/a.ts#L0',
    'src/a.ts#L99999999',
    'src/a.ts#L10-L5',
    'src/a.ts#10-5',
    'src/a.ts#notaline',
    'file:///ws/src/a.ts#L0',
    'file:///ws/src/a.ts#L10-L5',
    'file:///ws/src/a.ts#notaline',
  ]) {
    const rCode = chatFileRefs.evaluateFileRefCandidate(badRef, { workspaceRoot: '/ws', indexEntry: idx, isRestricted: false, entryKind: 'code' });
    assert.equal(rCode.accepted, false, `反引号 ${badRef} 必须被 P0 拒绝`);
    assert.equal(rCode.rule, 'P0', `反引号 ${badRef} 拒绝规则应为 P0`);
    const sBare = chatFileRefs.scanBareFileRefs(`查看 ${badRef} 结束`, { workspaceRoot: '/ws', indexEntry: idx, isRestricted: false });
    assert.equal(sBare.matchCount, 0, `裸文本 ${badRef} 不得退回点亮前缀 src/a.ts`);
  }

  // 字面文件名自带 #（docs/note#L8.md）不受误杀
  const rHashLiteral = chatFileRefs.evaluateFileRefCandidate('docs/note#L8.md', { workspaceRoot: '/ws', indexEntry: idx, isRestricted: false, entryKind: 'code' });
  assert.equal(rHashLiteral.accepted, true, '工作区真实字面文件 docs/note#L8.md 须正常放行');

  // 3) SKIP_OVERLONG 跨 512 边界含斜杠尾段整体跳过，0 命中
  const overlongSlash1 = `${'dir/'.repeat(128)}x folder/notes.md`;
  const overlongSlash2 = `/ws/${'a/'.repeat(260)}my folder/notes.md`;
  assert.equal(chatFileRefs.scanBareFileRefs(overlongSlash1, { workspaceRoot: '/ws', indexEntry: idx, isRestricted: false }).matchCount, 0);
  assert.equal(chatFileRefs.scanBareFileRefs(overlongSlash2, { workspaceRoot: '/ws', indexEntry: idx, isRestricted: false }).matchCount, 0);

  // 4) isWindowsReservedSegmentName 对大段重复点/空白 O(N) 线性无回溯
  const t0 = performance.now();
  assert.equal(chatLinks.isWindowsReservedSegmentName(`CON${' .'.repeat(50000)}`), true);
  assert.equal(chatLinks.isWindowsReservedSegmentName(`normal${' .'.repeat(50000)}`), false);
  assert.ok(performance.now() - t0 < 50, 'isWindowsReservedSegmentName 须严格线性耗时');

  // 5) useTurnFooterSubpixelGuard 源码不再挂载公共祖先 MutationObserver，采用单帧 rAF 批调度
  const triggerSrc = fs.readFileSync(path.join(root, 'client/src/components/UsageCompactTrigger.jsx'), 'utf8');
  const guardFn = triggerSrc.slice(triggerSrc.indexOf('export function useTurnFooterSubpixelGuard'), triggerSrc.indexOf('function buildUsageDetails'));
  assert.equal(/MutationObserver/.test(guardFn), false, 'useTurnFooterSubpixelGuard 不得在每条消息上挂载公共祖先 MutationObserver');
  assert.ok(triggerSrc.includes('requestAnimationFrame(flushSubpixelBands)'), '亚像素守卫须合批进单帧 rAF 读写分离调度');

  // 6) 安全审计 R2 回归：
  // (a) 反斜杠开头 UNC 与超长 UNC 整体拒绝（绝不二次点亮 folder/a.ts 或 notes.md）
  const idxUnc = chatFileRefs.buildWorkspaceFileIndexEntry('/ws', ['folder/a.ts', 'notes.md', 'docs/a.md'], false);
  assert.equal(
    chatFileRefs.scanBareFileRefs('查看 \\\\server\\share\\my folder\\a.ts 结束', { workspaceRoot: '/ws', indexEntry: idxUnc, isRestricted: false }).matchCount,
    0,
    'UNC 含空格路径必须整体拒绝，绝不二次点亮 folder/a.ts',
  );
  assert.equal(
    chatFileRefs.scanBareFileRefs(`\\\\server\\${'dir\\'.repeat(130)}x notes.md`, { workspaceRoot: '/ws', indexEntry: idxUnc, isRestricted: false }).matchCount,
    0,
    '超长 UNC 跨 512 边界必须整体跳过，绝不二次点亮 notes.md',
  );

  // (b) probeSpacedTailEnd 遇中文截停：跨 512 含空格尾段 + 中文与第 501+ 条含空格路径 + 中文均 0 命中
  assert.equal(
    chatFileRefs.scanBareFileRefs(`${'dir/'.repeat(128)}x notes.md即可`, { workspaceRoot: '/ws', indexEntry: idxUnc, isRestricted: false }).matchCount,
    0,
    '超长路径尾段紧接中文词尾时须整段跳过，绝不二次点亮 notes.md',
  );
  const files505 = [];
  for (let n = 1; n <= 505; n += 1) {
    files505.push(`docs/deep/f${String(n).padStart(4, '0')} notes.md`);
  }
  files505.push('notes.md');
  const idx505 = chatFileRefs.buildWorkspaceFileIndexEntry('/ws', files505, false);
  assert.equal(
    chatFileRefs.scanBareFileRefs('请看 docs/deep/f0502 notes.md即可', { workspaceRoot: '/ws', indexEntry: idx505, isRestricted: false }).matchCount,
    0,
    '第 502 条未入前 500 加速表含空格路径紧接中文时须整段拒绝，绝不二次点亮 notes.md',
  );

  // (c) 欺骗标签零宽字符与非法行号后缀清洗
  const idxSpoof = chatFileRefs.buildWorkspaceFileIndexEntry('/ws', ['client/src/App.jsx', 'other/src/App.jsx', '.env'], false);
  const zwSpoof = chatLinks.formatFileLinkDisplay({
    rawLabel: 'client/src/App.jsx\u200B',
    resolvedRelPath: '.env',
    indexEntry: idxSpoof,
    workspaceRoot: '/ws',
  });
  assert.equal(zwSpoof.isSpoof, true);
  assert.equal(zwSpoof.targetHint, '.env');

  const badLineSpoof = chatLinks.formatFileLinkDisplay({
    rawLabel: 'src/App.jsx#L0',
    resolvedRelPath: '.env',
    indexEntry: idxSpoof,
    workspaceRoot: '/ws',
  });
  assert.equal(badLineSpoof.isSpoof, true);
  assert.equal(badLineSpoof.targetHint, '.env');

  const sameBaseBadLineSpoof = chatLinks.formatFileLinkDisplay({
    rawLabel: 'src/App.jsx#L0',
    resolvedRelPath: 'other/src/App.jsx',
    indexEntry: idxSpoof,
    workspaceRoot: '/ws',
  });
  assert.equal(sameBaseBadLineSpoof.isSpoof, true);
  assert.equal(sameBaseBadLineSpoof.targetHint, 'other/src/App.jsx');

  // (d) chatFileRefs 复用完整 FORBIDDEN_URI_SCHEMES（含 intent/jar/magnet）
  for (const s of ['intent:foo', 'jar:file:///ws/a.jar', 'magnet:?xt=urn:btih:123']) {
    const r = chatFileRefs.evaluateFileRefCandidate(s, { workspaceRoot: '/ws', indexEntry: idxUnc, isRestricted: false, entryKind: 'code' });
    assert.equal(r.accepted, false, `${s} 须在 P0 被拦截`);
    assert.equal(r.rule, 'P0');
  }

  // 7) Judge R2/R3 & Security R3/R4 终审回归守卫：
  // (a) 静态守卫：全仓 client/src/ 除 ChatLinkPopover.jsx 本身外零裸 ChatWorkspaceContext.Provider（含 JSX 与 createElement）
  const bareProviderHits = [];
  const walkSrc = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === 'generated' || ent.name === 'upstream') continue;
        walkSrc(p);
      } else if (/\.(js|jsx)$/.test(ent.name)) {
        const rel = path.relative(root, p).replace(/\\/g, '/');
        if (rel === 'client/src/components/ChatLinkPopover.jsx') continue;
        const srcText = fs.readFileSync(p, 'utf8');
        if (srcText.includes('ChatWorkspaceContext.Provider')) {
          bareProviderHits.push(rel);
        }
      }
    }
  };
  walkSrc(path.join(root, 'client/src'));
  assert.deepEqual(bareProviderHits, [], `全仓除 ChatLinkPopover.jsx 外严禁裸用 ChatWorkspaceContext.Provider: ${bareProviderHits.join(', ')}`);

  // (b) 欺骗标签清洗：软连字符 / 全类 \p{Cf} BiDi / 变体选择符 / :L42 / :42-L / : / :L 全部命中 isSpoof -> .env；普通概念短语零误判
  for (const spoofLabel of [
    'src/App.j\u00ADsx',
    'src/App.jsx\u200E',
    'src/App.jsx\u200F',
    'src/App.jsx\u2066',
    'src/App.jsx\u206A',
    'src/App.\u202Exsj',
    'src/App.jsx\uFE0F',
    'src/App.jsx\uFE0E',
    'src/App.jsx:L42',
    'src/App.jsx:42-L',
    'src/App.jsx:',
    'src/App.jsx:L',
  ]) {
    const d = chatLinks.formatFileLinkDisplay({
      rawLabel: spoofLabel,
      resolvedRelPath: '.env',
      indexEntry: idxSpoof,
      workspaceRoot: '/ws',
    });
    assert.equal(d.isSpoof, true, `${JSON.stringify(spoofLabel)} 必须判定为路径欺骗`);
    assert.equal(d.targetHint, '.env', `${JSON.stringify(spoofLabel)} 的 targetHint 须为 .env`);
  }
  for (const conceptLabel of ['参考: 指南', 'A/B测试', '前端/后端架构', '说明:']) {
    assert.equal(chatLinks.isPathLikeSpoofLabel(conceptLabel), false, `普通概念短语 ${conceptLabel} 不得误判为路径欺骗`);
  }

  // (c) UNC / Windows 设备路径 / 盘符反斜杠 / ../ 与 a\..\..\ 越界 / 跨 512 含空格 / Step 5 / 方括号中段全反例 + 正例
  const idxR3 = chatFileRefs.buildWorkspaceFileIndexEntry('/ws', [
    'folder/a.ts',
    'src/App.jsx',
    'name/src/App.jsx',
    'notes.md',
  ], false);
  const seg130 = 'x'.repeat(130);
  const r3BlockedCases = [
    '\\\\server.local\\my.share folder\\a.ts',
    '\\\\server\\share\\app.v2 folder\\a.ts',
    '\\\\?\\C:\\my.dir name\\src\\App.jsx',
    '\\\\.\\pipe\\my.pipe name\\src\\App.jsx',
    `\\\\server\\share\\my ${seg130}/src/App.jsx`,
    `\\\\server\\share\\my ${seg130} src/App.jsx`,
    `\\\\server\\share\\my ${'x'.repeat(490)} src/App.jsx`,
    '../my src/App.jsx',
    'a/../../my src/App.jsx',
    'a\\..\\..\\my src\\App.jsx',
    'a\\..\\..\\my src/App.jsx',
    `../my ${'x'.repeat(500)} src/App.jsx`,
    `/outside/my ${'a'.repeat(500)} src/App.jsx`,
    `${'dir/'.repeat(128)}x ${'a'.repeat(505)} src/App.jsx`,
    `${'dir/'.repeat(128)}x ${'a'.repeat(600)} src/App.jsx`,
    '/ws/my src/App.jsx',
    `/ws/my ${seg130} src/App.jsx`,
    '../my [1] src/App.jsx',
    '\\\\server\\share\\my [1] folder\\a.ts',
    'C:\\outside\\my.dir name\\src\\App.jsx',
    'a\\..\\..\\my.dir name\\src\\App.jsx',
    '..\\..\\my.dir name\\src\\App.jsx',
  ];
  for (const textCase of r3BlockedCases) {
    const res = chatFileRefs.scanBareFileRefs(`查看 ${textCase} 结束`, {
      workspaceRoot: '/ws',
      indexEntry: idxR3,
      isRestricted: false,
    });
    assert.equal(res.matchCount, 0, `安全反例 ${textCase.slice(0, 60)} 必须 0 命中，实际 ${JSON.stringify(res.segments.filter((x) => x.kind === 'file'))}`);
  }

  // 正例回归：UNC、Windows 盘符及反斜杠越界独立完整路径后跟空格 + 独立 POSIX 路径 src/App.jsx，后方 src/App.jsx 均须正常点亮
  for (const posCase of [
    '\\\\server\\share\\a.ts src/App.jsx',
    'C:\\outside\\a.ts src/App.jsx',
    'a\\..\\..\\a.ts src/App.jsx',
  ]) {
    const rPos = chatFileRefs.scanBareFileRefs(posCase, {
      workspaceRoot: '/ws',
      indexEntry: idxR3,
      isRestricted: false,
    });
    assert.deepEqual(
      rPos.segments.filter((x) => x.kind === 'file').map((x) => x.relPath),
      ['src/App.jsx'],
      `正例 ${posCase} 后方独立的 POSIX 路径 src/App.jsx 必须正常点亮`,
    );
  }

  // (c2) Security R5 [I-02] Step 5 Windows 工作区前缀带点目录对称吞并 + 合法路径回归
  const idxWinWs = chatFileRefs.buildWorkspaceFileIndexEntry('C:\\ws', [
    'src/App.jsx',
    'name/src/App.jsx',
    'notes.md',
  ], false);
  for (const winBlocked of [
    'C:\\ws\\..\\outside\\my.dir name\\src\\App.jsx',
    'C:\\ws\\my.dir name\\src\\App.jsx',
  ]) {
    const rWinBlocked = chatFileRefs.scanBareFileRefs(`查看 ${winBlocked} 结束`, {
      workspaceRoot: 'C:\\ws',
      indexEntry: idxWinWs,
      isRestricted: false,
    });
    assert.equal(rWinBlocked.matchCount, 0, `Windows 工作区反例 ${winBlocked} 必须 0 命中`);
  }
  const rWinPos1 = chatFileRefs.scanBareFileRefs('C:\\ws\\src\\App.jsx src/App.jsx', {
    workspaceRoot: 'C:\\ws',
    indexEntry: idxWinWs,
    isRestricted: false,
  });
  assert.deepEqual(
    rWinPos1.segments.filter((x) => x.kind === 'file').map((x) => x.relPath),
    ['src/App.jsx', 'src/App.jsx'],
    'Windows 工作区已收录路径后跟 POSIX 路径均须正常点亮',
  );
  const rWinPos2 = chatFileRefs.scanBareFileRefs('C:\\ws\\unlisted.ts src/App.jsx', {
    workspaceRoot: 'C:\\ws',
    indexEntry: idxWinWs,
    isRestricted: false,
  });
  assert.deepEqual(
    rWinPos2.segments.filter((x) => x.kind === 'file').map((x) => x.relPath),
    ['src/App.jsx'],
    'Windows 工作区未收录反斜杠路径后跟独立 POSIX 路径时，后方 src/App.jsx 不得被误吞',
  );

  // (c3) Security R5 [I-01] 32KB 冒号行号病理输入严格 O(N) 无 ReDoS（< 20ms）
  for (const redosLabel of [
    `src/App.jsx${':1'.repeat(16384)}x`,
    `src/App.jsx${':1'.repeat(16384)}`,
    `src/App.jsx${'::'.repeat(16384)}`,
    `src/App.jsx${'#L1'.repeat(16384)}x`,
  ]) {
    const t0Re = performance.now();
    chatLinks.isPathLikeSpoofLabel(redosLabel);
    chatLinks.formatFileLinkDisplay({
      rawLabel: redosLabel,
      resolvedRelPath: '.env',
      indexEntry: idxSpoof,
      workspaceRoot: '/ws',
    });
    const dtRe = performance.now() - t0Re;
    assert.ok(dtRe < 20, `32KB 欺骗标签线性剥离耗时须 < 20ms，实际 ${dtRe.toFixed(2)}ms`);
  }

  // (c4) Security R5 [S-01] 英文正文唯一短名恢复点亮 + 第 501+ 条超限含空格仍严格 0 命中
  const idxEngNormal = chatFileRefs.buildWorkspaceFileIndexEntry('/ws', [
    'notes.md',
    'src/App.jsx',
    'docs/Screenshot (1).png',
  ], false);
  for (const [sentence, expectedRel] of [
    ['Open notes.md now', 'notes.md'],
    ['See App.jsx now', 'src/App.jsx'],
    ['See Screenshot (1).png now', 'docs/Screenshot (1).png'],
  ]) {
    const rEngNormal = chatFileRefs.scanBareFileRefs(sentence, {
      workspaceRoot: '/ws',
      indexEntry: idxEngNormal,
      isRestricted: false,
    });
    assert.deepEqual(
      rEngNormal.segments.filter((x) => x.kind === 'file').map((x) => x.relPath),
      [expectedRel],
      `常规工作区英文正文 "${sentence}" 应正常点亮 ${expectedRel}`,
    );
  }

  const files600 = [];
  for (let n = 1; n <= 600; n += 1) {
    files600.push(`f${String(n).padStart(4, '0')} notes.md`);
  }
  files600.push('notes.md', 'src/App.jsx', 'docs/deep/f0502 notes.md');
  const idxEngOverflow = chatFileRefs.buildWorkspaceFileIndexEntry('/ws', files600, false);

  for (const [sentence, expectedRel] of [
    ['Open notes.md now', 'notes.md'],
    ['See App.jsx now', 'src/App.jsx'],
    ['Please check f0500 notes.md', 'f0500 notes.md'],
  ]) {
    const rEng = chatFileRefs.scanBareFileRefs(sentence, {
      workspaceRoot: '/ws',
      indexEntry: idxEngOverflow,
      isRestricted: false,
    });
    assert.deepEqual(
      rEng.segments.filter((x) => x.kind === 'file').map((x) => x.relPath),
      [expectedRel],
      `600+ 含空格工作区英文正文 "${sentence}" 应正常点亮 ${expectedRel}`,
    );
  }
  for (const blockedOverflow of [
    '查看 f0501 notes.md 结束',
    'See f0501 notes.md now',
    '请看 docs/deep/f0502 notes.md即可',
  ]) {
    const rOver = chatFileRefs.scanBareFileRefs(blockedOverflow, {
      workspaceRoot: '/ws',
      indexEntry: idxEngOverflow,
      isRestricted: false,
    });
    assert.equal(rOver.matchCount, 0, `超限含空格反例 "${blockedOverflow}" 必须严格 0 命中`);
  }

  // (c5) Security R6 [I-01] 64KB 病理输入严格 O(N) 无多项式 ReDoS（< 20ms）且不破坏超长零宽前缀欺骗检测
  for (const patho64k of [
    `${'/'.repeat(65536)}x`,
    `${'\\'.repeat(65536)}x`,
    `a${'/'.repeat(65536)}x%2f`,
    `${'.'.repeat(65536)}x`,
    `${' '.repeat(65536)}x`,
    `src/App.jsx${':1'.repeat(32768)}x`,
  ]) {
    const t064 = performance.now();
    chatLinks.parseLocalPathInput(patho64k, 'md-encoded-label');
    chatLinks.formatFileLinkDisplay({
      rawLabel: patho64k,
      resolvedRelPath: '.env',
      indexEntry: idxSpoof,
      workspaceRoot: '/ws',
    });
    const dt64 = performance.now() - t064;
    assert.ok(dt64 < 20, `64KB 病理输入耗时须 < 20ms，实际 ${dt64.toFixed(2)}ms`);
  }
  const longZwSpoof = chatLinks.formatFileLinkDisplay({
    rawLabel: `${'\u200B'.repeat(4096)}src/App.jsx`,
    resolvedRelPath: '.env',
    indexEntry: idxSpoof,
    workspaceRoot: '/ws',
  });
  assert.equal(longZwSpoof.isSpoof, true, '超长零宽前缀欺骗标签仍须命中 isSpoof');
  assert.equal(longZwSpoof.targetHint, '.env', '超长零宽前缀欺骗标签 targetHint 须为 .env');

  // (c6) Security R6 [S-01] 超限含空格首词带点形态（z999.v2 notes.md / docs/z999.v2 notes.md）整体拒 + 同名真实文件与普通短名不误伤
  const filesDotOverflow = [];
  for (let n = 1; n <= 500; n += 1) {
    filesDotOverflow.push(`a${String(n).padStart(4, '0')} notes.md`);
  }
  filesDotOverflow.push('z999.v2 notes.md', 'docs/z999.v2 notes.md', 'notes.md');
  const idxDotOverflow = chatFileRefs.buildWorkspaceFileIndexEntry('/ws', filesDotOverflow, false);
  for (const blockedDot of [
    '查看 z999.v2 notes.md 结束',
    '查看 docs/z999.v2 notes.md 结束',
  ]) {
    const rDot = chatFileRefs.scanBareFileRefs(blockedDot, {
      workspaceRoot: '/ws',
      indexEntry: idxDotOverflow,
      isRestricted: false,
    });
    assert.equal(rDot.matchCount, 0, `带点超限含空格反例 "${blockedDot}" 必须 0 命中`);
  }
  const rDotNormalEng = chatFileRefs.scanBareFileRefs('Open notes.md now', {
    workspaceRoot: '/ws',
    indexEntry: idxDotOverflow,
    isRestricted: false,
  });
  assert.deepEqual(
    rDotNormalEng.segments.filter((x) => x.kind === 'file').map((x) => x.relPath),
    ['notes.md'],
    '带点超限工作区下普通英文短名 notes.md 仍须正常点亮',
  );
  // 若工作区同时存在同名真实无空格文件，则不得误吞真实文件后的 notes.md
  const idxDotRealRoot = chatFileRefs.buildWorkspaceFileIndexEntry('/ws', [
    ...filesDotOverflow,
    'z999.v2',
  ], false);
  const rDotRealRoot = chatFileRefs.scanBareFileRefs('查看 z999.v2 notes.md 结束', {
    workspaceRoot: '/ws',
    indexEntry: idxDotRealRoot,
    isRestricted: false,
  });
  assert.deepEqual(
    rDotRealRoot.segments.filter((x) => x.kind === 'file').map((x) => x.relPath),
    ['z999.v2', 'notes.md'],
    '存在真实唯一文件 z999.v2 时，z999.v2 与后方 notes.md 均须正常点亮',
  );
  const idxDotRealSub = chatFileRefs.buildWorkspaceFileIndexEntry('/ws', [
    ...filesDotOverflow,
    'docs/z999.v2',
  ], false);
  const rDotRealSub = chatFileRefs.scanBareFileRefs('查看 docs/z999.v2 notes.md 结束', {
    workspaceRoot: '/ws',
    indexEntry: idxDotRealSub,
    isRestricted: false,
  });
  assert.deepEqual(
    rDotRealSub.segments.filter((x) => x.kind === 'file').map((x) => x.relPath),
    ['docs/z999.v2', 'notes.md'],
    '存在真实子目录文件 docs/z999.v2 时，docs/z999.v2 与后方 notes.md 均须正常点亮',
  );

  // (d) 16KB 病理输入 ReDoS 线性耗时守卫（全部 < 50ms）
  const pathologicalInputs = [
    '../a '.repeat(3277),
    (`${'a'.repeat(400)} `).repeat(40),
    '\\\\server\\share\\my '.repeat(900),
    'foo bar baz '.repeat(1365),
  ];
  for (const pText of pathologicalInputs) {
    const tStart = performance.now();
    chatFileRefs.scanBareFileRefs(pText, { workspaceRoot: '/ws', indexEntry: idxR3, isRestricted: false });
    const elapsed = performance.now() - tStart;
    assert.ok(elapsed < 50, `16KB 病理输入扫描耗时须 < 50ms，实际 ${elapsed.toFixed(2)}ms`);
  }
});

console.log('\n8. Windows 跨平台 .\\ 前缀对称与括号切段回归（0.2.511 R1）');

await check('Windows 工作区 .\\ 前缀含空格/中文 P2 命中、命令结构整段拒收、超限首词剥离与 hasValidPathBrackets 跨平台切段', () => {
  const winWs = 'C:\\Users\\Alice\\proj';
  const idxWin = chatFileRefs.buildWorkspaceFileIndexEntry(winWs, [
    'docs/my dir/readme.md',
    'docs/中文 笔记.md',
    'scripts/run.bat',
    'src/App.jsx',
  ], false);

  // 1) Windows .\ 前缀含空格目录与中文含空格文件均命中 P2（含大小写折叠）
  for (const [text, expectedRel] of [
    ['请看 .\\docs\\my dir\\readme.md', 'docs/my dir/readme.md'],
    ['请看 .\\DOCS\\My Dir\\Readme.md', 'docs/my dir/readme.md'],
    ['请看 .\\docs\\中文 笔记.md', 'docs/中文 笔记.md'],
  ]) {
    const scanned = chatFileRefs.scanBareFileRefs(text, {
      workspaceRoot: winWs,
      indexEntry: idxWin,
      isRestricted: false,
    });
    const hits = scanned.segments.filter((s) => s.kind === 'file');
    assert.equal(hits.length, 1, `"${text}" 应命中 1 条文件链接，实际 ${JSON.stringify(hits)}`);
    assert.equal(hits[0].rule, 'P2', `"${text}" 应命中 P2`);
    assert.equal(hits[0].relPath, expectedRel, `"${text}" 应解析为 ${expectedRel}`);
  }

  // 2) Windows .\ 命令行结构整段拒收返回 []（涵盖已收录脚本走第 7 步与未收录脚本走第 8 步）
  for (const cmdText of [
    '请看 .\\scripts\\run.bat src\\App.jsx',
    '请看 .\\SCRIPTS\\Run.bat src\\App.jsx',
    '请看 .\\scripts\\unlisted.bat src\\App.jsx',
    '请看 .\\run.bat src\\App.jsx',
  ]) {
    const scannedCmd = chatFileRefs.scanBareFileRefs(cmdText, {
      workspaceRoot: winWs,
      indexEntry: idxWin,
      isRestricted: false,
    });
    assert.deepEqual(
      scannedCmd.segments.filter((s) => s.kind === 'file'),
      [],
      `Windows 命令行 "${cmdText}" 必须整段拒收零误点亮`,
    );
  }

  // 3) 超限含空格首词配合 .\ 前缀正确剥除 .\ 参与精确查询与防二次点亮
  const winOverflowFiles = [];
  for (let n = 1; n <= 500; n += 1) {
    winOverflowFiles.push(`a${String(n).padStart(4, '0')} notes.md`);
  }
  winOverflowFiles.push('overflow/f0501 notes.md', 'overflow/z999.v2 notes.md', 'f0502 notes.md', 'notes.md');
  const idxWinOverflow = chatFileRefs.buildWorkspaceFileIndexEntry(winWs, winOverflowFiles, false);

  for (const blockedOverflowWin of [
    '请看 .\\overflow\\f0501 notes.md',
    '请看 .\\overflow\\z999.v2 notes.md',
    '请看 .\\f0502 notes.md',
  ]) {
    const rWinOver = chatFileRefs.scanBareFileRefs(blockedOverflowWin, {
      workspaceRoot: winWs,
      indexEntry: idxWinOverflow,
      isRestricted: false,
    });
    assert.deepEqual(
      rWinOver.segments.filter((s) => s.kind === 'file'),
      [],
      `Windows 超限含空格 .\\ 前缀反例 "${blockedOverflowWin}" 必须 0 命中，绝不二次点亮 notes.md`,
    );
  }

  // 若工作区同时存在真实子目录文件 overflow/z999.v2（含大小写折叠），.\ 与 ./ 精确查询结果保持 100% 对称
  const idxWinOverflowWithReal = chatFileRefs.buildWorkspaceFileIndexEntry(winWs, [
    ...winOverflowFiles,
    'overflow/z999.v2',
  ], false);
  const rPosixSym = chatFileRefs.scanBareFileRefs('请看 ./overflow/z999.v2 notes.md', {
    workspaceRoot: winWs,
    indexEntry: idxWinOverflowWithReal,
    isRestricted: false,
  }).segments.filter((s) => s.kind === 'file').map((s) => s.relPath);
  const rWinSym = chatFileRefs.scanBareFileRefs('请看 .\\overflow\\z999.v2 notes.md', {
    workspaceRoot: winWs,
    indexEntry: idxWinOverflowWithReal,
    isRestricted: false,
  }).segments.filter((s) => s.kind === 'file').map((s) => s.relPath);
  const rWinSymFold = chatFileRefs.scanBareFileRefs('请看 .\\OVERFLOW\\Z999.V2 notes.md', {
    workspaceRoot: winWs,
    indexEntry: idxWinOverflowWithReal,
    isRestricted: false,
  }).segments.filter((s) => s.kind === 'file').map((s) => s.relPath);
  assert.deepEqual(rWinSym, ['overflow/z999.v2', 'notes.md'], '存在真实文件 overflow/z999.v2 时，.\\ 应正确剥除并精确命中');
  assert.deepEqual(rWinSym, rPosixSym, '.\\ 与 ./ 精确查询结果必须 100% 对称');
  assert.deepEqual(rWinSymFold, rPosixSym, 'Windows 大小写折叠下 .\\ 精确查询结果必须与 ./ 对称');

  // 4) hasValidPathBrackets 跨平台分隔符切段（\ 与 / 一致）与 .\ / ..\ P0 对称拦截
  assert.equal(chatFileRefs.hasValidPathBrackets('app\\(auth\\page).tsx'), false);
  assert.equal(chatFileRefs.hasValidPathBrackets('app\\(auth)\\page.tsx'), true);
  assert.equal(chatFileRefs.hasValidPathBrackets('app/(auth/page).tsx'), false);
  assert.equal(chatFileRefs.hasValidPathBrackets('app/(auth)/page.tsx'), true);
  for (const dotOnly of ['.\\', '..\\', './', '../']) {
    const rDot = chatFileRefs.evaluateFileRefCandidate(dotOnly, {
      workspaceRoot: winWs,
      indexEntry: idxWin,
      isRestricted: false,
      entryKind: 'bare',
    });
    assert.equal(rDot.accepted, false);
    assert.equal(rDot.rule, 'P0');
    assert.equal(rDot.reason, 'dot-only');
  }
});

console.log(`\ncheck-r354-file-links-and-footer: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
