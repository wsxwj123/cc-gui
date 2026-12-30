#!/usr/bin/env node
// r352 M11 白盒单元测试：覆盖 chatLinks.js 冒号行号剥离、chatFileRefs.js 词法快筛 + 四级消歧 + LRU 12 项与分屏保护，
// 以及后端 GET /api/files/search?limit= 严格正整数校验与缓存键/截断透传。
// Run: node tests/unit/check-r352-chat-file-refs.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r352-file-refs-')));
const HOME = path.join(TMP, 'home');
const CLAUDE_DIR = path.join(HOME, '.claude');
const PROJECTS_DIR = path.join(CLAUDE_DIR, 'projects');
const WS = path.join(TMP, 'my space repo');
const SSH_DIR = path.join(HOME, '.ssh');

for (const d of [
  PROJECTS_DIR,
  SSH_DIR,
  path.join(WS, 'src', 'a'),
  path.join(WS, 'src', 'b'),
  path.join(WS, 'docs'),
]) {
  fs.mkdirSync(d, { recursive: true });
}
fs.writeFileSync(path.join(SSH_DIR, 'id_rsa'), 'SECRET\n');
for (let i = 0; i < 65; i += 1) {
  fs.writeFileSync(path.join(WS, 'docs', `doc-${String(i).padStart(2, '0')}.md`), `# doc ${i}\n`);
}
fs.writeFileSync(path.join(WS, 'Dockerfile'), 'FROM node:22\n');
fs.writeFileSync(path.join(WS, 'src', 'a', 'index.js'), 'export const a = 1;\n');
fs.writeFileSync(path.join(WS, 'src', 'b', 'index.js'), 'export const b = 2;\n');

process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
process.env.CGUI_DISABLE_FILE_WATCHER = '1';

const chatLinks = await import('../../client/src/utils/chatLinks.js');
const chatFileRefs = await import('../../client/src/utils/chatFileRefs.js');
const turnChanged = await import('../../client/src/utils/turnChangedFiles.js');
const { projectDirNameOf } = await import('../../server/utils/safe-path.js');
const { default: filesRouter } = await import('../../server/routes/files.js');
const { default: express } = await import('express');

const hash = projectDirNameOf(WS);
const projDir = path.join(PROJECTS_DIR, hash);
fs.mkdirSync(projDir, { recursive: true });
fs.writeFileSync(path.join(projDir, '.cgui-meta.json'), JSON.stringify({ cwd: WS, addedAt: Date.now() }));

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}\n      ${String(err?.stack || err).split('\n').slice(0, 6).join('\n      ')}`);
  }
}

console.log('1. chatLinks.js stripTrailingColonLineRange 与 #L 优先');

await check('合法冒号行号与列号区间全部通过（含省略 L 的 #120-145；冒号逆序区间按 r354 P0 拦截）', () => {
  const cases = [
    ['src/app.js:120', 'src/app.js', 120, 120],
    ['src/app.js:120:5', 'src/app.js', 120, 120],
    ['src/app.js:120-145', 'src/app.js', 120, 145],
    ['src/app.js:120-L145', 'src/app.js', 120, 145],
    ['src/app.js:120:5-130', 'src/app.js', 120, 130],
    ['src/app.js:120:5-130:20', 'src/app.js', 120, 130],
    ['README.md:10', 'README.md', 10, 10],
    ['Dockerfile:3-8', 'Dockerfile', 3, 8],
    ['src/app.js#120-145', 'src/app.js', 120, 145],
    ['file:///Users/alice/ws/app.js:42:3', '/Users/alice/ws/app.js', 42, 42],
  ];
  for (const [href, expectPath, s, e] of cases) {
    const res = chatLinks.classifyMarkdownHref(href);
    assert.equal(res.kind, 'local-file', `${href} 应解析为 local-file，实际 ${JSON.stringify(res)}`);
    assert.equal(res.filePath, expectPath, href);
    assert.equal(res.startLine, s, href);
    assert.equal(res.endLine, e, href);
  }
  assert.equal(chatLinks.classifyMarkdownHref('src/app.js:145-120').kind, 'blocked', '冒号逆序区间 :145-120 应被 P0 拦截');
});

await check('已有 #L 时严禁二次剥离冒号；盘符/空名/非数字/编码/越界严厉拦截', () => {
  for (const bad of [
    'foo.js:12#L5',
    'C:120',
    ':120',
    'src/:120',
    'file%3Astream',
    'docs/file.txt:stream',
    'docs/a.txt:Zone.Identifier',
    'src/app.js:0',
    'src/app.js:120:0',
    'src/app.js:9999999',
    'src/app.js:120:99999999',
  ]) {
    const res = chatLinks.classifyMarkdownHref(bad);
    assert.equal(res.kind, 'blocked', `应拦截 ${bad}，实际为 ${JSON.stringify(res)}`);
  }
});

console.log('2. chatFileRefs.js 词法快筛、四级消歧与 LRU 12 项保护');

await check('含空格工作区前缀剥离保留原始大小写 + 纯数字/代码词/命令/版本号/孤立点严禁误亮', () => {
  // 含空格 macOS 路径
  const macPre = chatFileRefs.quickPrecheckInlineFileRef('/Users/wsxwj/Desktop/claude/claude gui/client/src/App.jsx:42-50', '/Users/wsxwj/Desktop/claude/claude gui/');
  assert.ok(macPre);
  assert.equal(macPre.candidatePath, 'client/src/App.jsx');
  assert.equal(macPre.startLine, 42);
  assert.equal(macPre.endLine, 50);

  // Windows 大小写折叠比对但切片保留原始大小写
  const winPre = chatFileRefs.quickPrecheckInlineFileRef('c:\\my repo\\Src\\App.jsx:18', 'C:\\My Repo\\');
  assert.ok(winPre);
  assert.equal(winPre.candidatePath, 'Src/App.jsx');
  assert.equal(winPre.startLine, 18);

  // 根目录 / 特判
  const rootPre = chatFileRefs.quickPrecheckInlineFileRef('/etc/hosts', '/');
  assert.ok(rootPre);
  assert.equal(rootPre.candidatePath, 'etc/hosts');

  // 无后缀真实文件与含空格/括号真实文件通过快筛
  const df = chatFileRefs.quickPrecheckInlineFileRef('Dockerfile', '/repo');
  assert.ok(df);
  assert.equal(df.candidatePath, 'Dockerfile');
  const spaced = chatFileRefs.quickPrecheckInlineFileRef('docs/my notes.md:12', '/repo');
  assert.ok(spaced);
  assert.equal(spaced.candidatePath, 'docs/my notes.md');
  assert.equal(spaced.startLine, 12);
  const paren = chatFileRefs.quickPrecheckInlineFileRef('Screenshot (1).png', '/repo');
  assert.ok(paren);
  assert.equal(paren.candidatePath, 'Screenshot (1).png');

  // r354 M2: 三类编码来源与 a%20b.md / a b.md 同存隔离
  const uriInCode = chatFileRefs.quickPrecheckInlineFileRef('file:///repo/docs/a%20b.md', '/repo');
  assert.ok(uriInCode);
  assert.equal(uriInCode.sourceKind, 'raw-uri');
  assert.equal(uriInCode.candidatePath, 'docs/a b.md');
  const literalPct = chatFileRefs.quickPrecheckInlineFileRef('docs/a%20b.md', '/repo');
  assert.ok(literalPct);
  assert.equal(literalPct.sourceKind, 'fs-literal');
  assert.equal(literalPct.candidatePath, 'docs/a%20b.md');

  // 安全防误判矩阵：全部拦在快筛层
  for (const noise of [
    '0', '200', '403', 'v0.2.509', '127.0.0.1', '1.2.3',
    './test.sh a.ts', '--watch', '-f', '@scope/pkg',
    'https://example.com/a.js', 'javascript:alert(1)',
    './', '../', '.', '..', 'a=1', 'foo()', 'arr[0]', 'a && b',
  ]) {
    assert.equal(chatFileRefs.quickPrecheckInlineFileRef(noise, '/repo'), null, `应拦截 ${noise}`);
  }
});

await check('四级消歧：精确 > 本轮写优先于读 > 未截断全局唯一短名 > 截断态禁用全局短名与重名保守', () => {
  const indexFull = chatFileRefs.buildWorkspaceFileIndexEntry('/repo', [
    'Dockerfile',
    'src/a/index.js',
    'src/b/index.js',
    'src/uniqueUtil.js',
  ], false);
  const indexTrunc = chatFileRefs.buildWorkspaceFileIndexEntry('/repo', [
    'Dockerfile',
    'src/uniqueUtil.js',
  ], true);

  const turn = {
    toolCalls: [
      { id: 't1', name: 'Read', input: { file_path: '/repo/src/a/index.js' }, result: { content: 'ok', isError: false } },
      { id: 't2', name: 'Edit', input: { file_path: '/repo/src/b/index.js', old_string: 'a', new_string: 'b' }, result: { content: 'ok', isError: false } },
    ],
  };
  const touched = turnChanged.extractTurnTouchedFiles(turn, '/repo');

  // ① 精确相对路径
  const pExact = chatFileRefs.quickPrecheckInlineFileRef('src/a/index.js:10', '/repo');
  const rExact = chatFileRefs.resolveInlineFileRef(pExact, indexFull, touched);
  assert.equal(rExact?.relPath, 'src/a/index.js');
  assert.equal(rExact?.tier, 1);

  // ② 短名本轮改过优先于读过
  const pShort = chatFileRefs.quickPrecheckInlineFileRef('index.js', '/repo');
  const rTouched = chatFileRefs.resolveInlineFileRef(pShort, indexFull, touched);
  assert.equal(rTouched?.relPath, 'src/b/index.js');
  assert.equal(rTouched?.tier, 2);

  // 无本轮触达时重名短名保守不亮
  assert.equal(chatFileRefs.resolveInlineFileRef(pShort, indexFull, []), null);

  // ③ 未截断全局唯一短名（含无后缀 Dockerfile）
  const pUnique = chatFileRefs.quickPrecheckInlineFileRef('uniqueUtil.js', '/repo');
  const rUnique = chatFileRefs.resolveInlineFileRef(pUnique, indexFull, []);
  assert.equal(rUnique?.relPath, 'src/uniqueUtil.js');
  assert.equal(rUnique?.tier, 3);

  const pDock = chatFileRefs.quickPrecheckInlineFileRef('Dockerfile', '/repo');
  assert.equal(chatFileRefs.resolveInlineFileRef(pDock, indexFull, [])?.relPath, 'Dockerfile');

  // ③ 截断态严格禁用全局短名推断！
  assert.equal(chatFileRefs.resolveInlineFileRef(pUnique, indexTrunc, []), null);
  assert.equal(chatFileRefs.resolveInlineFileRef(pDock, indexTrunc, []), null);

  // 代码词不在索引中绝不点亮
  const pCode = chatFileRefs.quickPrecheckInlineFileRef('console.log', '/repo');
  assert.equal(chatFileRefs.resolveInlineFileRef(pCode, indexFull, touched), null);
});

await check('LRU 12 项缓存驱逐 + 活跃分屏工作区保护', () => {
  chatFileRefs._resetWorkspaceFileIndexForTest();
  chatFileRefs.setActiveWorkspaceRoots(['/ws-0', '/ws-1']);
  for (let i = 0; i < 16; i += 1) {
    const r = `/ws-${i}`;
    chatFileRefs._injectWorkspaceFileIndexForTest(r, chatFileRefs.buildWorkspaceFileIndexEntry(r, ['a.js'], false));
  }
  assert.ok(chatFileRefs.getWorkspaceFileIndexSnapshot('/ws-0'), '活跃分屏 /ws-0 不得被驱逐');
  assert.ok(chatFileRefs.getWorkspaceFileIndexSnapshot('/ws-1'), '活跃分屏 /ws-1 不得被驱逐');
  assert.equal(chatFileRefs.getWorkspaceFileIndexSnapshot('/ws-2'), null, '非活跃旧工作区 /ws-2 应被 LRU 驱逐');
  chatFileRefs._resetWorkspaceFileIndexForTest();
});

console.log('3. 后端 GET /api/files/search?limit= 契约与敏感目录门禁');

const app = express();
app.use('/api', filesRouter);
const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}`;

try {
  await check('省略或非法 limit（0/-5/abc/50abc/重复数组）维持 50 条且仅返 { files }', async () => {
    for (const qs of [
      `cwd=${encodeURIComponent(WS)}`,
      `cwd=${encodeURIComponent(WS)}&limit=0`,
      `cwd=${encodeURIComponent(WS)}&limit=-5`,
      `cwd=${encodeURIComponent(WS)}&limit=abc`,
      `cwd=${encodeURIComponent(WS)}&limit=50abc`,
      `cwd=${encodeURIComponent(WS)}&limit=10&limit=20`,
    ]) {
      const r = await fetch(`${baseUrl}/api/files/search?${qs}`);
      assert.equal(r.status, 200, qs);
      const d = await r.json();
      assert.equal(d.files.length, 50, `${qs} 应截断在默认 50 条`);
      assert.equal('truncated' in d, false, `${qs} 不应返回 truncated 字段`);
    }
  });

  await check('合法正整数 limit 返回 { files, truncated } 并真实反映是否截断', async () => {
    const rSmall = await fetch(`${baseUrl}/api/files/search?cwd=${encodeURIComponent(WS)}&limit=20`);
    assert.equal(rSmall.status, 200);
    const dSmall = await rSmall.json();
    assert.equal(dSmall.files.length, 20);
    assert.equal(dSmall.truncated, true);

    const rLarge = await fetch(`${baseUrl}/api/files/search?cwd=${encodeURIComponent(WS)}&limit=20000`);
    assert.equal(rLarge.status, 200);
    const dLarge = await rLarge.json();
    assert.ok(dLarge.files.length >= 68, `应返回全量文件，实际 ${dLarge.files.length}`);
    assert.equal(dLarge.truncated, false);
  });

  await check('公网受限模式访问敏感目录继续返回 403', async () => {
    const r = await fetch(`${baseUrl}/api/files/search?cwd=${encodeURIComponent(SSH_DIR)}&limit=100`, {
      headers: { 'X-Forwarded-For': '203.0.113.5' },
    });
    assert.equal(r.status, 403);
  });
} finally {
  server.close();
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\ncheck-r352-chat-file-refs: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
