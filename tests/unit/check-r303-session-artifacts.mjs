// check-r303-session-artifacts.mjs: r303 PKG-1 E4 完整夹具单测与安全路由测试。
// 覆盖 PLAN.md §2、§3.3、§7 E4 与 INTERFACE.md §1 / B-01..B-07 全部后端契约。
// 运行：node tests/unit/check-r303-session-artifacts.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 隔离临时 HOME（先于导入服务端模块设置，保证所有路径门禁与会话定位均落在隔离目录）
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r303-pkg1-')));
const HOME = path.join(TMP, 'home');
const CLAUDE_DIR = path.join(HOME, '.claude');
const PROJECTS_DIR = path.join(CLAUDE_DIR, 'projects');
const WS = path.join(TMP, 'workspace');
const OUTSIDE = path.join(TMP, 'outside');

for (const d of [
  PROJECTS_DIR,
  path.join(HOME, '.claude-gui'),
  path.join(HOME, '.ssh'),
  WS,
  OUTSIDE,
]) {
  fs.mkdirSync(d, { recursive: true });
}

// 预埋受保护凭据文件（供 403 与防覆盖校验）
const SETTINGS_JSON_PATH = path.join(CLAUDE_DIR, 'settings.json');
const SETTINGS_ORIG = '{"env":{"ANTHROPIC_AUTH_TOKEN":"secret-do-not-touch"}}\n';
fs.writeFileSync(SETTINGS_JSON_PATH, SETTINGS_ORIG);
fs.writeFileSync(path.join(HOME, '.ssh', 'config'), 'Host secret\n');
fs.writeFileSync(path.join(OUTSIDE, 'secret.md'), '# outside secret\n');

process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
process.env.CGUI_DISABLE_FILE_WATCHER = '1';
for (const k of Object.keys(process.env)) {
  if (/^ANTHROPIC_/.test(k) || /^(https?|all)_proxy$/i.test(k) || k === 'CLAUDE_CONFIG_DIR') {
    delete process.env[k];
  }
}

const {
  sha256Hex,
  sha256Hex16,
  contentHashOf,
  isValidArtifactId,
  stripLocalWinLongPrefix,
  hasUnsafeDotSegments,
  hasWindowsReservedOrAds,
  normalizeArtifactPathKey,
  artifactBasename,
  fileArtifactId,
  normalizeFenceLangFamily,
  extractPreviewFences,
  PLAN_ARTIFACT_ID,
} = await import('../../server/utils/artifact-id.js');

const {
  applySingleEdit,
  isProtectedArtifactPath,
  hasHighRiskHiddenDirSegment,
  listSessionArtifacts,
  getSessionArtifactVersion,
  getSessionArtifactDiff,
  getArtifactsCacheStats,
  clearArtifactsCache,
  MAX_DETAIL_CONTENT_BYTES,
} = await import('../../server/services/session-artifacts.js');

const { projectDirNameOf } = await import('../../server/utils/safe-path.js');
const { RUNTIME_DIR } = await import('../../server/computer-use/cu-common.js');
const { buildRevealSpec } = await import('../../server/utils/reveal-path.js');
const { default: express } = await import('express');
const { createArtifactsRouter, artifactsBodyErrorHandler } = await import('../../server/routes/artifacts.js');
const { default: filesRouter } = await import('../../server/routes/files.js');

// 登记工作区 WS，使 checkWorkspacePath 放行 WS 内部文件
const WS_HASH = projectDirNameOf(WS);
const WS_PROJ_DIR = path.join(PROJECTS_DIR, WS_HASH);
fs.mkdirSync(WS_PROJ_DIR, { recursive: true });
fs.writeFileSync(path.join(WS_PROJ_DIR, '.cgui-meta.json'), JSON.stringify({ cwd: WS, addedAt: Date.now() }));

// 构建隔离 Express 服务（主路由 + 超时注入子路由）
const app = express();
app.use(express.json({ limit: '25mb' }));
app.use('/api', createArtifactsRouter());
app.use('/api/timeout-test', createArtifactsRouter({
  realpathOf: () => new Promise(() => {}), // 永不返回，模拟卡死的挂载卷
  realpathTimeoutMs: 60,
}));
app.use('/api', filesRouter);
app.use('/api', artifactsBodyErrorHandler);

const server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
const port = server.address().port;

const call = (method, reqPath, body, { host, rawBody } = {}) => new Promise((resolve, reject) => {
  const payload = rawBody !== undefined ? rawBody : (body === undefined ? '' : JSON.stringify(body));
  const headers = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) };
  if (host) headers.host = host;
  const req = http.request({ host: '127.0.0.1', port, path: reqPath, method, headers }, (res) => {
    let s = '';
    res.on('data', (c) => { s += c; });
    res.on('end', () => {
      let parsed = null;
      try { parsed = JSON.parse(s); } catch { /* non-json */ }
      resolve({ status: res.statusCode, body: parsed, text: s });
    });
  });
  req.on('error', reject);
  req.end(payload);
});

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push(true);
    console.log(`  ok  ${name}`);
  } catch (err) {
    results.push(false);
    console.log(`  FAIL ${name}\n       ${String(err?.stack || err).split('\n').slice(0, 6).join('\n       ')}`);
  }
}

let sidCounter = 1;
function nextSid() {
  const hex = String(sidCounter++).padStart(12, '0');
  return `a1b2c3d4-0000-4000-8000-${hex}`;
}

function writeJsonl(filePath, records) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf-8');
}

function mkUser(uuid, parentUuid, text, ts, extra = {}) {
  return {
    type: 'user',
    uuid,
    parentUuid,
    cwd: WS,
    timestamp: ts,
    message: { role: 'user', content: text },
    ...extra,
  };
}

function mkAssistant(uuid, parentUuid, blocks, ts, extra = {}) {
  return {
    type: 'assistant',
    uuid,
    parentUuid,
    cwd: WS,
    timestamp: ts,
    message: { id: `msg-${uuid}`, role: 'assistant', model: 'claude-sonnet-4-6', content: blocks },
    ...extra,
  };
}

function mkToolResult(uuid, parentUuid, toolUseId, content, ts, { isError = false, toolUseResult } = {}) {
  return {
    type: 'user',
    uuid,
    parentUuid,
    cwd: WS,
    timestamp: ts,
    ...(toolUseResult ? { toolUseResult } : {}),
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: toolUseId, content, is_error: isError }],
    },
  };
}

function writeBackupFile(sid, backupFileName, text) {
  const dir = path.join(CLAUDE_DIR, 'file-history', sid);
  fs.mkdirSync(dir, { recursive: true });
  const fp = path.join(dir, backupFileName);
  fs.writeFileSync(fp, text, 'utf-8');
  return fp;
}

// ── 1. artifact-id.js 纯 JS 零 Node 依赖与核心契约 ─────────────────────────────────
console.log('[1. artifact-id.js 跨端零依赖与核心规范]');

await check('零 Node 依赖源码静态审计（无 node:*、process、Buffer）', async () => {
  const rawSrc = fs.readFileSync(new URL('../../server/utils/artifact-id.js', import.meta.url), 'utf8');
  // 剥离单行/多行注释后再审计代码体，确保无任何真实 Node 依赖引用
  const src = rawSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.equal(/\bfrom\s+['"]node:/.test(src), false, '禁止导入 node:* 模块');
  assert.equal(/\bfrom\s+['"](?:path|fs|os|crypto|util)['"]/.test(src), false, '禁止导入 Node 内置模块');
  assert.equal(/\bprocess\./.test(src), false, '禁止访问 process.*');
  assert.equal(/\bBuffer\b/.test(src), false, '禁止访问 Buffer');
});

await check('同步 sha256Hex / sha256Hex16 与 Node crypto 逐字节对齐（ASCII + 边界块 + 中文 + Emoji）', async () => {
  const vectors = [
    '',
    'a',
    'abc',
    'a'.repeat(55),
    'a'.repeat(56),
    'a'.repeat(63),
    'a'.repeat(64),
    'a'.repeat(128),
    '中文架构设计文档 — 版本 v1',
    'emoji 🚀🎉👨‍👩‍👧‍👦 café naïve',
    'line1\r\nline2\nline3\n',
    'x'.repeat(20000),
  ];
  for (const v of vectors) {
    const expected = crypto.createHash('sha256').update(v, 'utf8').digest('hex');
    assert.equal(sha256Hex(v), expected, `sha256Hex mismatch on len=${v.length}`);
    assert.equal(sha256Hex16(v), expected.slice(0, 16));
  }
  assert.equal(contentHashOf('hello\n'), contentHashOf('hello'));
  assert.notEqual(contentHashOf('hello\n\n'), contentHashOf('hello'));
});

await check('isValidArtifactId / 路径长前缀 / 词法前点段 / 保留名与 ADS / 纯 JS 路径归一', async () => {
  assert.equal(isValidArtifactId('file:a3f8c21904be77d1'), true);
  assert.equal(isValidArtifactId('plan:session'), true);
  assert.equal(isValidArtifactId('fence:jsx_91e2a704bc5510ef'), true);
  for (const bad of ['', 'file:a/b', 'file:a\\b', 'file:..', 'file:a.b', 'file:%2F', 'file:a b', 'FILE:abc', `file:${'a'.repeat(65)}`]) {
    assert.equal(isValidArtifactId(bad), false, `should reject ${bad}`);
  }

  // stripLocalWinLongPrefix
  assert.deepEqual(stripLocalWinLongPrefix('\\\\?\\C:\\Proj\\Docs\\Spec.md'), {
    path: 'C:\\Proj\\Docs\\Spec.md', isUnsafeNetworkOrDevice: false, stripped: true,
  });
  for (const unsafe of ['\\\\host\\share\\a.md', '//host/share/a.md', '\\\\?\\UNC\\host\\share', '\\\\.\\pipe\\foo', '\\\\?\\Volume{123}\\a.md']) {
    assert.equal(stripLocalWinLongPrefix(unsafe).isUnsafeNetworkOrDevice, true, unsafe);
  }

  // hasUnsafeDotSegments
  assert.equal(hasUnsafeDotSegments('/a/../b.md'), true);
  assert.equal(hasUnsafeDotSegments('/a/./b.md'), true);
  assert.equal(hasUnsafeDotSegments('\\\\?\\C:\\Proj\\..\\a.md'), true);
  assert.equal(hasUnsafeDotSegments('/a/spec.md'), false);
  assert.equal(hasUnsafeDotSegments('/a/v1..v2.md'), false);

  // hasWindowsReservedOrAds
  for (const bad of ['/a/CON', '/a/CON.tar.gz', '/a/NUL.a.b', '/a/COM0', '/a/LPT0.md', '/a/lpt9 .txt', '/a/CON:stream', '/a/doc.md:hidden', 'C:\\Proj\\PRN.md']) {
    assert.equal(hasWindowsReservedOrAds(bad), true, `should flag ${bad}`);
  }
  for (const ok of ['C:\\Proj\\Docs\\Spec.md', '\\\\?\\C:\\Proj\\Docs\\Spec.md', '/Users/demo/console.js', '/Users/demo/v1..v2.md']) {
    assert.equal(hasWindowsReservedOrAds(ok), false, `should allow ${ok}`);
  }

  // normalizeArtifactPathKey
  assert.equal(normalizeArtifactPathKey('\\\\?\\C:\\Proj\\Docs\\Spec.md'), 'c:/proj/docs/spec.md');
  assert.equal(normalizeArtifactPathKey('C:\\Proj\\Docs\\Spec.md'), 'c:/proj/docs/spec.md');
  assert.equal(normalizeArtifactPathKey('c:/proj/docs/spec.md'), 'c:/proj/docs/spec.md');
  assert.equal(normalizeArtifactPathKey('C:\\Proj\\sub\\..\\Docs\\Spec.md'), 'c:/proj/docs/spec.md');
  assert.equal(normalizeArtifactPathKey('C:\\'), 'c:/');
  assert.equal(normalizeArtifactPathKey('/Users/Demo/a//b/../Spec.md'), '/Users/Demo/a/Spec.md');
  assert.equal(normalizeArtifactPathKey('/'), '/');
  assert.equal(normalizeArtifactPathKey('\\\\host\\share\\a.md'), null);
  assert.equal(artifactBasename('C:\\Proj\\Docs\\Spec.md'), 'Spec.md');
});

await check('extractPreviewFences: 嵌套围栏状态机 + tsx/react→jsx 归一 + 4 级标题 + 未闭合草稿', async () => {
  const md = [
    '### 销售看板',
    '```tsx',
    'export default function App() { return <div>v1</div>; }',
    '```',
    '````markdown',
    '```jsx',
    'export default function NestedShouldBeIgnored() { return null; }',
    '```',
    '````',
    '~~~svg title="架构图"',
    '<svg><title>ignored-by-L1</title></svg>',
    '~~~',
    '```react',
    'export default function CounterWidget() { return <button>+</button>; }',
    '```',
    '```mermaid',
    'graph TD',
    '  A --> B',
    '```',
    '```jsx',
    'export default function UnclosedStreaming() {',
  ].join('\n');
  const fences = extractPreviewFences(md, { turnKey: 'u-1' });
  assert.equal(fences.length, 5);
  assert.equal(fences[0].langFamily, 'jsx');
  assert.equal(fences[0].renderKind, 'tsx');
  assert.equal(fences[0].title, '销售看板');
  assert.equal(fences[0].titleLevel, 2);
  assert.equal(fences[0].closed, true);

  assert.equal(fences[1].langFamily, 'svg');
  assert.equal(fences[1].title, '架构图');
  assert.equal(fences[1].titleLevel, 1);

  assert.equal(fences[2].langFamily, 'jsx');
  assert.equal(fences[2].title, 'CounterWidget');
  assert.equal(fences[2].titleLevel, 3);

  assert.equal(fences[3].langFamily, 'mermaid');
  assert.equal(fences[3].titleLevel, 4);
  assert.match(fences[3].mergeKey, /^slot:mermaid:u-1:/);

  assert.equal(fences[4].closed, false);
  assert.equal(fences[4].langFamily, 'jsx');
});

// ── 2. E4 聚合引擎核心夹具测试 ────────────────────────────────────────────────────
console.log('[2. session-artifacts.js E4 完整夹具]');

await check('E4-1 (B-01a): Write → 2×Edit → 失败 Edit 跳过 → 紧邻重复 Write 跳过 → 回滚 Write 保留 + 正/反/同版 diff', async () => {
  clearArtifactsCache();
  const sid = nextSid();
  const targetFile = path.join(WS, 'docs', 'spec.md');
  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  fs.writeFileSync(targetFile, '# Spec\nline 1\n');

  const records = [
    mkUser('u1', null, '写文档', '2026-12-23T09:00:00.000Z'),
    mkAssistant('a1', 'u1', [
      { type: 'tool_use', id: 't1', name: 'Write', input: { file_path: targetFile, content: '# Spec\nline 1\n' } },
      { type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: targetFile, old_string: 'line 1', new_string: 'line 2' } },
      { type: 'tool_use', id: 't3', name: 'Edit', input: { file_path: targetFile, old_string: 'line 2', new_string: 'line 3' } },
      { type: 'tool_use', id: 't4', name: 'Edit', input: { file_path: targetFile, old_string: 'line 3', new_string: 'FAILED' } },
      { type: 'tool_use', id: 't5', name: 'Write', input: { file_path: targetFile, content: '# Spec\nline 3\n' } },
      { type: 'tool_use', id: 't6', name: 'Write', input: { file_path: targetFile, content: '# Spec\nline 1\n' } },
    ], '2026-12-23T09:01:00.000Z'),
    mkToolResult('tr1', 'a1', 't4', 'permission denied', '2026-12-23T09:01:01.000Z', { isError: true }),
  ];
  writeJsonl(path.join(WS_PROJ_DIR, `${sid}.jsonl`), records);

  const list = await listSessionArtifacts({ sessionId: sid, projectHash: WS_HASH, sdkRead: async () => null });
  assert.equal(list.artifacts.length, 1);
  const art = list.artifacts[0];
  assert.equal(isValidArtifactId(art.id), true);
  assert.equal(art.versionCount, 4, '跳过失败 Edit 与紧邻重复 Write，保留回滚版 v4');
  assert.equal(art.versions[0].contentHash, contentHashOf('# Spec\nline 1\n'));
  assert.equal(art.versions[3].contentHash, contentHashOf('# Spec\nline 1\n'));
  assert.equal(art.versions[2].contentHash, contentHashOf('# Spec\nline 3\n'));

  const d13 = await getSessionArtifactDiff({ sessionId: sid, projectHash: WS_HASH, artifactId: art.id, fromVersion: 1, toVersion: 3, sdkRead: async () => null });
  assert.match(d13.diff, /-line 1/);
  assert.match(d13.diff, /\+line 3/);
  const d31 = await getSessionArtifactDiff({ sessionId: sid, projectHash: WS_HASH, artifactId: art.id, fromVersion: 3, toVersion: 1, sdkRead: async () => null });
  assert.match(d31.diff, /-line 3/);
  assert.match(d31.diff, /\+line 1/);
  const d22 = await getSessionArtifactDiff({ sessionId: sid, projectHash: WS_HASH, artifactId: art.id, fromVersion: 2, toVersion: 2, sdkRead: async () => null });
  assert.equal(d22.diff, '');
  assert.equal(d22.additions, 0);
  assert.equal(d22.deletions, 0);
  assert.equal(d22.degraded, false);
});

await check('E4-2/E4-3: MultiEdit 成功原子重放 + 部分失配回滚 + 空 old_string / 非唯一匹配拒换 + 422 跨版 diff', async () => {
  clearArtifactsCache();
  const sid = nextSid();
  const filePath = path.join(WS, 'multi.md');
  // 磁盘不创建该文件，确保无法层 2 逆推
  const records = [
    mkUser('u1', null, '测试 MultiEdit 与边界', '2026-12-23T09:00:00.000Z'),
    mkAssistant('a1', 'u1', [
      { type: 'tool_use', id: 't1', name: 'Write', input: { file_path: filePath, content: 'dup\ndup\nalpha\nbeta\n' } },
      // MultiEdit 全部成功 → v2 full
      {
        type: 'tool_use', id: 't2', name: 'MultiEdit',
        input: {
          file_path: filePath,
          edits: [
            { old_string: 'alpha', new_string: 'ALPHA' },
            { old_string: 'beta', new_string: 'BETA' },
          ],
        },
      },
      // 空 old_string → 层 0 拒换 → v3 patch-only
      { type: 'tool_use', id: 't3', name: 'Edit', input: { file_path: filePath, old_string: '', new_string: 'boom' } },
      // 恢复 full → v4
      { type: 'tool_use', id: 't4', name: 'Write', input: { file_path: filePath, content: 'dup\ndup\nalpha\nbeta\n' } },
      // 非唯一匹配 dup（出现 2 次且非 replace_all）→ 拒换 → v5 patch-only
      { type: 'tool_use', id: 't5', name: 'Edit', input: { file_path: filePath, old_string: 'dup', new_string: 'DUP' } },
      // 恢复 full → v6
      { type: 'tool_use', id: 't6', name: 'Write', input: { file_path: filePath, content: 'one\ntwo\n' } },
      // MultiEdit 第 2 条失配 → 整步回滚降级 patch-only → v7，附 @@ edit #k @@
      {
        type: 'tool_use', id: 't7', name: 'MultiEdit',
        input: {
          file_path: filePath,
          edits: [
            { old_string: 'one', new_string: 'ONE' },
            { old_string: 'NOT_EXIST', new_string: 'TWO' },
          ],
        },
      },
    ], '2026-12-23T09:01:00.000Z'),
  ];
  writeJsonl(path.join(WS_PROJ_DIR, `${sid}.jsonl`), records);

  const aid = fileArtifactId(filePath);
  const v2 = await getSessionArtifactVersion({ sessionId: sid, projectHash: WS_HASH, artifactId: aid, version: 2, sdkRead: async () => null });
  assert.equal(v2.snapshotQuality, 'full');
  assert.equal(v2.content, 'dup\ndup\nALPHA\nBETA\n');

  const v3 = await getSessionArtifactVersion({ sessionId: sid, projectHash: WS_HASH, artifactId: aid, version: 3, sdkRead: async () => null });
  assert.equal(v3.snapshotQuality, 'patch-only');
  assert.equal(v3.content, null);

  const v5 = await getSessionArtifactVersion({ sessionId: sid, projectHash: WS_HASH, artifactId: aid, version: 5, sdkRead: async () => null });
  assert.equal(v5.snapshotQuality, 'patch-only');
  assert.equal(v5.content, null);

  const v7 = await getSessionArtifactVersion({ sessionId: sid, projectHash: WS_HASH, artifactId: aid, version: 7, sdkRead: async () => null });
  assert.equal(v7.snapshotQuality, 'patch-only');
  assert.equal(v7.content, null);
  assert.match(v7.diffFromPrev, /@@ edit #1 @@/);
  assert.match(v7.diffFromPrev, /@@ edit #2 @@/);

  // 跨非相邻版本命中 patch-only → 422 ARTIFACT_DIFF_UNAVAILABLE
  await assert.rejects(
    () => getSessionArtifactDiff({ sessionId: sid, projectHash: WS_HASH, artifactId: aid, fromVersion: 1, toVersion: 7, sdkRead: async () => null }),
    (e) => e.status === 422 && e.code === 'ARTIFACT_DIFF_UNAVAILABLE',
  );
  // 相邻正向单步 to === from + 1 → 返回该步 diff
  const adj = await getSessionArtifactDiff({ sessionId: sid, projectHash: WS_HASH, artifactId: aid, fromVersion: 6, toVersion: 7, sdkRead: async () => null });
  assert.match(adj.diff, /@@ edit #1 @@/);
});

await check('E4-4 (B-02a): 层 1 原生备份（计划文件首版 Edit / 跨回合首改断链续链 / 同回合先改后断链不误用 / 符号链备份拒绝 / 工作区首版 Edit 过滤）', async () => {
  clearArtifactsCache();
  const sid = nextSid();
  const plansDir = path.join(CLAUDE_DIR, 'plans');
  fs.mkdirSync(plansDir, { recursive: true });
  const f1 = path.join(plansDir, 'tier1-first-edit.md');
  const f2 = path.join(WS, 'tier1-same-turn.md');
  const f3 = path.join(plansDir, 'tier1-symlink-backup.md');
  const fWsFirstEdit = path.join(WS, 'ws-first-edit.md');
  const b1 = '1111111111111111@v1';
  const b2 = '2222222222222222@v1';
  const b3 = '3333333333333333@v1';
  const b4 = '4444444444444444@v1';
  writeBackupFile(sid, b1, 'hello old\n');
  writeBackupFile(sid, b2, 'cross turn external\n');
  writeBackupFile(sid, b3, 'turn-start-content\n');
  // 恶意符号链备份指向 settings.json
  const symDir = path.join(CLAUDE_DIR, 'file-history', sid);
  fs.mkdirSync(symDir, { recursive: true });
  fs.symlinkSync(SETTINGS_JSON_PATH, path.join(symDir, b4));

  const records = [
    {
      type: 'file-history-snapshot',
      messageId: 'u1',
      snapshot: {
        messageId: 'u1',
        trackedFileBackups: {
          [f1]: { backupFileName: b1, version: 1, realParentDir: plansDir },
          'tier1-same-turn.md': { backupFileName: b3, version: 1, realParentDir: WS },
          [f3]: { backupFileName: b4, version: 1, realParentDir: plansDir },
        },
      },
    },
    mkUser('u1', null, '回合 1', '2026-12-23T09:00:00.000Z'),
    mkAssistant('a1', 'u1', [
      // 原生计划文件首版即 Edit → 走层 1 备份 b1 → full
      { type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: f1, old_string: 'old', new_string: 'new' } },
      // 同回合先 Write，再因中途外部改动导致 Edit 匹配了回合初备份内容 → 绝不可误用回合初备份 b3！
      { type: 'tool_use', id: 'w2', name: 'Write', input: { file_path: f2, content: 'mid-turn-written\n' } },
      { type: 'tool_use', id: 'e2', name: 'Edit', input: { file_path: f2, old_string: 'turn-start-content', new_string: 'SHOULD_NOT_USE_B3' } },
      // 计划文件备份是符号链 → 层 1 必须拒绝 → patch-only
      { type: 'tool_use', id: 'e3', name: 'Edit', input: { file_path: f3, old_string: 'secret-do-not-touch', new_string: 'hacked' } },
      // 工作区已有文件首版 Edit → r306 收录门禁直接过滤
      { type: 'tool_use', id: 'e_ws', name: 'Edit', input: { file_path: fWsFirstEdit, old_string: 'a', new_string: 'b' } },
    ], '2026-12-23T09:01:00.000Z'),
    // 回合 2：f1 跨回合被外部改盘，新回合首改 Edit 匹配新备份 b2 → 层 1 续链成功
    {
      type: 'file-history-snapshot',
      messageId: 'u2',
      snapshot: {
        messageId: 'u2',
        trackedFileBackups: {
          [f1]: { backupFileName: b2, version: 2, realParentDir: plansDir },
        },
      },
    },
    mkUser('u2', 'a1', '回合 2', '2026-12-23T09:05:00.000Z'),
    mkAssistant('a2', 'u2', [
      { type: 'tool_use', id: 'e4', name: 'Edit', input: { file_path: f1, old_string: 'external', new_string: 'recovered' } },
    ], '2026-12-23T09:06:00.000Z'),
  ];
  writeJsonl(path.join(WS_PROJ_DIR, `${sid}.jsonl`), records);

  const list = await listSessionArtifacts({ sessionId: sid, projectHash: WS_HASH, sdkRead: async () => null });
  assert.equal(list.artifacts.some((a) => a.id === fileArtifactId(fWsFirstEdit)), false, '工作区首版 Edit 应被过滤');

  const f1v1 = await getSessionArtifactVersion({ sessionId: sid, projectHash: WS_HASH, artifactId: fileArtifactId(f1), version: 1, sdkRead: async () => null });
  assert.equal(f1v1.snapshotQuality, 'full');
  assert.equal(f1v1.content, 'hello new\n');

  const f1v2 = await getSessionArtifactVersion({ sessionId: sid, projectHash: WS_HASH, artifactId: fileArtifactId(f1), version: 2, sdkRead: async () => null });
  assert.equal(f1v2.snapshotQuality, 'full');
  assert.equal(f1v2.content, 'cross turn recovered\n');

  const f2v2 = await getSessionArtifactVersion({ sessionId: sid, projectHash: WS_HASH, artifactId: fileArtifactId(f2), version: 2, sdkRead: async () => null });
  assert.equal(f2v2.snapshotQuality, 'patch-only', '同回合先改后断链绝不误用回合初备份');
  assert.equal(f2v2.content, null);

  const f3v1 = await getSessionArtifactVersion({ sessionId: sid, projectHash: WS_HASH, artifactId: fileArtifactId(f3), version: 1, sdkRead: async () => null });
  assert.equal(f3v1.snapshotQuality, 'patch-only', '符号链备份必须被拒绝');
  assert.equal(f3v1.content, null);
});

await check('E4-5 (B-02b/c): 层 2 末尾断链后缀逆推 + 正向逐字节核验 + 禁越 Write + 删除/replace_all/缺失盘面收敛 patch-only + 工作区首版 Edit/失败 Write 过滤', async () => {
  clearArtifactsCache();
  const sid = nextSid();
  const plansDir = path.join(CLAUDE_DIR, 'plans');
  fs.mkdirSync(plansDir, { recursive: true });
  const fPartial = path.join(WS, 'tier2-partial.md');
  const fAfterWrite = path.join(plansDir, 'tier2-before-write.md');
  const fDelTail = path.join(plansDir, 'tier2-del-tail.md');
  const fMissing = path.join(plansDir, 'tier2-missing.md');
  const fWsEditThenWrite = path.join(WS, 'ws-edit-then-write.md');
  const fWsFailedWriteEdit = path.join(WS, 'ws-failed-write-edit.md');

  // fPartial 盘面：v1 Write(full) → v2 删除编辑(new_string='') → v3 Edit(a→b) → v4 Edit(b→c)
  // 预期：v1 full 不受污染，v2 列表/详情均为 patch-only，v3/v4 列表 reconstructable、详情 reconstructed
  fs.writeFileSync(fPartial, 'HEAD\nbody c\n');
  // fAfterWrite（计划文件）：v1 断链 Edit → v2 Write(full)，绝不越过 Write 逆推 v1
  fs.writeFileSync(fAfterWrite, 'fresh write\n');
  // fDelTail（计划文件）：末版为删除编辑 new_string === '' → 列表直接收敛 patch-only，严禁把盘面当末版！
  fs.writeFileSync(fDelTail, 'remain\n');

  const records = [
    mkUser('u1', null, '层 2 测试', '2026-12-23T09:00:00.000Z'),
    mkAssistant('a1', 'u1', [
      // fPartial
      { type: 'tool_use', id: 'p1', name: 'Write', input: { file_path: fPartial, content: 'ORIGINAL FULL\n' } },
      { type: 'tool_use', id: 'p2', name: 'Edit', input: { file_path: fPartial, old_string: 'EXTERNAL_ONLY', new_string: '' } },
      { type: 'tool_use', id: 'p3', name: 'Edit', input: { file_path: fPartial, old_string: 'body a', new_string: 'body b' } },
      { type: 'tool_use', id: 'p4', name: 'Edit', input: { file_path: fPartial, old_string: 'body b', new_string: 'body c' } },
      // fAfterWrite
      { type: 'tool_use', id: 'aw1', name: 'Edit', input: { file_path: fAfterWrite, old_string: 'x', new_string: 'y' } },
      { type: 'tool_use', id: 'aw2', name: 'Write', input: { file_path: fAfterWrite, content: 'fresh write\n' } },
      // fDelTail
      { type: 'tool_use', id: 'dt1', name: 'Edit', input: { file_path: fDelTail, old_string: 'a', new_string: 'b' } },
      { type: 'tool_use', id: 'dt2', name: 'Edit', input: { file_path: fDelTail, old_string: 'gone', new_string: '' } },
      // fMissing（磁盘不存在）
      { type: 'tool_use', id: 'ms1', name: 'Edit', input: { file_path: fMissing, old_string: 'foo', new_string: 'bar' } },
      // 工作区先 Edit 再 Write → 首条成功操作不是 Write，不收录
      { type: 'tool_use', id: 'ew1', name: 'Edit', input: { file_path: fWsEditThenWrite, old_string: 'a', new_string: 'b' } },
      { type: 'tool_use', id: 'ew2', name: 'Write', input: { file_path: fWsEditThenWrite, content: '# overwritten\n' } },
      // 工作区首次 Write 失败，后续 Edit → 不收录
      { type: 'tool_use', id: 'fw1', name: 'Write', input: { file_path: fWsFailedWriteEdit, content: '# fail\n' } },
      { type: 'tool_use', id: 'fw2', name: 'Edit', input: { file_path: fWsFailedWriteEdit, old_string: 'a', new_string: 'b' } },
    ], '2026-12-23T09:01:00.000Z'),
    mkToolResult('tr_fw1', 'a1', 'fw1', 'user rejected', '2026-12-23T09:01:01.000Z', { isError: true }),
  ];
  writeJsonl(path.join(WS_PROJ_DIR, `${sid}.jsonl`), records);

  const list = await listSessionArtifacts({ sessionId: sid, projectHash: WS_HASH, sdkRead: async () => null });
  const byId = new Map(list.artifacts.map((a) => [a.id, a]));
  assert.equal(byId.has(fileArtifactId(fWsEditThenWrite)), false, '工作区先 Edit 再 Write 不应收录');
  assert.equal(byId.has(fileArtifactId(fWsFailedWriteEdit)), false, '工作区失败 Write 后 Edit 不应收录');

  const partialDto = byId.get(fileArtifactId(fPartial));
  assert.deepEqual(
    partialDto.versions.map((v) => v.snapshotQuality),
    ['full', 'patch-only', 'reconstructable', 'reconstructable'],
  );
  assert.equal(partialDto.versions[2].byteLength, null);
  assert.equal(partialDto.versions[2].contentHash, null);

  // 拉取详情触发层 2 逆推
  const pv1 = await getSessionArtifactVersion({ sessionId: sid, projectHash: WS_HASH, artifactId: partialDto.id, version: 1, sdkRead: async () => null });
  assert.equal(pv1.snapshotQuality, 'full');
  assert.equal(pv1.content, 'ORIGINAL FULL\n');

  const pv2 = await getSessionArtifactVersion({ sessionId: sid, projectHash: WS_HASH, artifactId: partialDto.id, version: 2, sdkRead: async () => null });
  assert.equal(pv2.snapshotQuality, 'patch-only');
  assert.equal(pv2.content, null);

  const pv3 = await getSessionArtifactVersion({ sessionId: sid, projectHash: WS_HASH, artifactId: partialDto.id, version: 3, sdkRead: async () => null });
  assert.equal(pv3.snapshotQuality, 'reconstructed');
  assert.equal(pv3.content, 'HEAD\nbody b\n');

  const pv4 = await getSessionArtifactVersion({ sessionId: sid, projectHash: WS_HASH, artifactId: partialDto.id, version: 4, sdkRead: async () => null });
  assert.equal(pv4.snapshotQuality, 'reconstructed');
  assert.equal(pv4.content, 'HEAD\nbody c\n');

  // fAfterWrite: v1 保持 patch-only
  const awDto = byId.get(fileArtifactId(fAfterWrite));
  assert.deepEqual(awDto.versions.map((v) => v.snapshotQuality), ['patch-only', 'full']);

  // fDelTail: 末版删除编辑，列表直接收敛 patch-only，详情 content === null
  const dtDto = byId.get(fileArtifactId(fDelTail));
  assert.deepEqual(dtDto.versions.map((v) => v.snapshotQuality), ['patch-only', 'patch-only']);
  const dtv2 = await getSessionArtifactVersion({ sessionId: sid, projectHash: WS_HASH, artifactId: dtDto.id, version: 2, sdkRead: async () => null });
  assert.equal(dtv2.snapshotQuality, 'patch-only');
  assert.equal(dtv2.content, null);

  // fMissing: 磁盘不存在，列表直接收敛 patch-only
  const msDto = byId.get(fileArtifactId(fMissing));
  assert.equal(msDto.existsOnDisk, false);
  assert.equal(msDto.versions[0].snapshotQuality, 'patch-only');

  fs.rmSync(fAfterWrite, { force: true });
  fs.rmSync(fDelTail, { force: true });
});

await check('E4-6 (B-05): Windows 长路径/大小写混写聚合 + CRLF 盘面/LF 入参（层 0 与层 2 均通过）', async () => {
  clearArtifactsCache();
  const sid = nextSid();
  const plansDir = path.join(CLAUDE_DIR, 'plans');
  fs.mkdirSync(plansDir, { recursive: true });
  const crlfDiskFile = path.join(plansDir, 'crlf-tier2.md');
  fs.writeFileSync(crlfDiskFile, 'title\r\nline two\r\nline three\r\n');

  const records = [
    mkUser('u1', null, 'Windows 与 CRLF', '2026-12-23T09:00:00.000Z'),
    mkAssistant('a1', 'u1', [
      // 同一 Windows 文件以 3 种形态交替 Write / Edit，且正文 CRLF、Edit 入参 LF
      { type: 'tool_use', id: 'w1', name: 'Write', input: { file_path: '\\\\?\\C:\\Proj\\Docs\\Spec.md', content: 'A\r\nB\r\nC\r\n' } },
      { type: 'tool_use', id: 'w2', name: 'Edit', input: { file_path: 'C:\\Proj\\Docs\\Spec.md', old_string: 'A\nB', new_string: 'A1\nB1' } },
      { type: 'tool_use', id: 'w3', name: 'Edit', input: { file_path: 'c:/proj/docs/spec.md', old_string: 'B1\nC', new_string: 'B1\nC2' } },
      // 计划文件首版即 Edit（LF 入参），盘面为 CRLF 文件 → 层 2 逆推 + 正向逐字节核验
      { type: 'tool_use', id: 'c1', name: 'Edit', input: { file_path: crlfDiskFile, old_string: 'title\nline 2', new_string: 'title\nline two' } },
    ], '2026-12-23T09:01:00.000Z'),
  ];
  writeJsonl(path.join(WS_PROJ_DIR, `${sid}.jsonl`), records);

  const list = await listSessionArtifacts({ sessionId: sid, projectHash: WS_HASH, sdkRead: async () => null });
  assert.equal(list.artifacts.length, 2);
  const winAid = fileArtifactId('C:\\Proj\\Docs\\Spec.md');
  const winV3 = await getSessionArtifactVersion({ sessionId: sid, projectHash: WS_HASH, artifactId: winAid, version: 3, sdkRead: async () => null });
  assert.equal(winV3.snapshotQuality, 'full');
  assert.equal(winV3.content, 'A1\r\nB1\r\nC2\r\n', '层 0 CRLF 回退保留主导 CRLF 换行');

  const crlfV1 = await getSessionArtifactVersion({ sessionId: sid, projectHash: WS_HASH, artifactId: fileArtifactId(crlfDiskFile), version: 1, sdkRead: async () => null });
  assert.equal(crlfV1.snapshotQuality, 'reconstructed');
  assert.equal(crlfV1.content, 'title\r\nline two\r\nline three\r\n');
  fs.rmSync(crlfDiskFile, { force: true });
});

await check('E4-7 (B-03): 计划书紧邻折叠保留回滚版 + 最新版首行标题 + 跨回合同名围栏聚合', async () => {
  clearArtifactsCache();
  const sid = nextSid();
  const records = [
    mkUser('u1', null, '做计划并写组件', '2026-12-23T09:00:00.000Z'),
    mkAssistant('a1', 'u1', [
      { type: 'tool_use', id: 'p1', name: 'ExitPlanMode', input: { plan: '# 初始计划\n步骤 1' } },
      { type: 'text', text: '### 计数器\n```jsx\nexport default function App(){ return <div>1</div>; }\n```' },
      { type: 'text', text: '```mermaid\ngraph LR\n  A --> B\n```' },
    ], '2026-12-23T09:01:00.000Z'),
    mkToolResult('ptr1', 'a1', 'p1', 'rejected', '2026-12-23T09:01:05.000Z', { isError: true }),
    mkUser('u2', 'ptr1', '改一下计划与组件', '2026-12-23T09:02:00.000Z'),
    mkAssistant('a2', 'u2', [
      // 与紧邻上一版相同但本次批准 → 折叠进 v1 且 approved=true
      { type: 'tool_use', id: 'p1b', name: 'ExitPlanMode', input: { plan: '# 初始计划\n步骤 1' } },
      // 不同计划 → v2
      { type: 'tool_use', id: 'p2', name: 'ExitPlanMode', input: { plan: '# 最终计划\n步骤 1\n步骤 2' } },
      // 回滚到与 v1 相同，但与紧邻 v2 不同 → 保留为 v3！
      { type: 'tool_use', id: 'p3', name: 'ExitPlanMode', input: { plan: '# 初始计划\n步骤 1' } },
      // 跨回合同名 jsx → 聚合为同一条目 v2
      { type: 'text', text: '### 计数器\n```jsx\nexport default function App(){ return <div>2</div>; }\n```' },
    ], '2026-12-23T09:03:00.000Z'),
    mkToolResult('ptr1b', 'a2', 'p1b', 'ok', '2026-12-23T09:03:01.000Z', { isError: false }),
    mkToolResult('ptr2', 'a2', 'p2', 'ok', '2026-12-23T09:03:02.000Z', { isError: false }),
    mkToolResult('ptr3', 'a2', 'p3', 'ok', '2026-12-23T09:03:03.000Z', { isError: false }),
  ];
  writeJsonl(path.join(WS_PROJ_DIR, `${sid}.jsonl`), records);

  const list = await listSessionArtifacts({ sessionId: sid, projectHash: WS_HASH, sdkRead: async () => null });
  const plan = list.artifacts.find((a) => a.id === PLAN_ARTIFACT_ID);
  assert.ok(plan);
  assert.equal(plan.versionCount, 3, 'v1(折叠批准), v2(最终计划), v3(回滚保留)');
  assert.equal(plan.versions[0].approved, true);
  assert.equal(plan.title, '初始计划', '顶层 title 取最新版首行标题');

  const jsxArt = list.artifacts.find((a) => a.sourceType === 'fence' && a.renderKind === 'jsx');
  assert.ok(jsxArt);
  assert.equal(jsxArt.title, '计数器');
  assert.equal(jsxArt.versionCount, 2);

  const mmdArt = list.artifacts.find((a) => a.sourceType === 'fence' && a.renderKind === 'mermaid');
  assert.ok(mmdArt);
  assert.equal(mmdArt.versionCount, 1);
});

await check('E4-8 (B-04): 废弃分支子代理 0 泄露 + 活跃子代理归属主回合 + 新子代理与 workflow 诞生即时失效缓存', async () => {
  clearArtifactsCache();
  const sid = nextSid();
  const activeSubFile = path.join(WS, 'active-sub.md');
  const abandonedSubFile = path.join(WS, 'abandoned.md');
  const lateSubFile = path.join(WS, 'late-sub.md');
  const wfSubFile = path.join(WS, 'wf-sub.md');

  // 主干 u1 -> a1(Task active) -> tr1 -> u2 -> a2(Workflow wf_active1)；废弃支线 a_old(Task abandoned) 挂在 u1 下
  const records = [
    mkUser('u1', null, '派发子代理', '2026-12-23T09:00:00.000Z'),
    mkAssistant('a_old', 'u1', [
      { type: 'tool_use', id: 'task-abandoned', name: 'Task', input: { prompt: 'old branch' } },
    ], '2026-12-23T09:00:10.000Z'),
    mkAssistant('a1', 'u1', [
      { type: 'tool_use', id: 'task-active', name: 'Task', input: { prompt: 'active branch' } },
      { type: 'tool_use', id: 'wf-call-1', name: 'Workflow', input: { name: 'demo' } },
    ], '2026-12-23T09:01:00.000Z'),
    mkToolResult('tr_wf', 'a1', 'wf-call-1', 'launched', '2026-12-23T09:01:05.000Z', {
      toolUseResult: { taskType: 'local_workflow', runId: 'wf_active1', taskId: 'wft1' },
    }),
  ];
  writeJsonl(path.join(WS_PROJ_DIR, `${sid}.jsonl`), records);

  const subDir = path.join(WS_PROJ_DIR, sid, 'subagents');
  fs.mkdirSync(subDir, { recursive: true });
  // 活跃普通子代理
  writeJsonl(path.join(subDir, 'agent-active1.jsonl'), [
    mkAssistant('sa1', null, [
      { type: 'tool_use', id: 'sw1', name: 'Write', input: { file_path: activeSubFile, content: '# Active Sub\n' } },
    ], '2026-12-23T09:01:10.000Z'),
  ]);
  fs.writeFileSync(path.join(subDir, 'agent-active1.meta.json'), JSON.stringify({ toolUseId: 'task-active' }));

  // 废弃分支子代理
  writeJsonl(path.join(subDir, 'agent-abandoned1.jsonl'), [
    mkAssistant('sb1', null, [
      { type: 'tool_use', id: 'sw2', name: 'Write', input: { file_path: abandonedSubFile, content: '# Abandoned\n' } },
    ], '2026-12-23T09:00:20.000Z'),
  ]);
  fs.writeFileSync(path.join(subDir, 'agent-abandoned1.meta.json'), JSON.stringify({ toolUseId: 'task-abandoned' }));

  // 模拟 SDK 仅返回活跃分支 (u1, a1, tr_wf)，不包含 a_old
  const mockSdkRead = async () => [
    { type: 'user', uuid: 'u1' },
    { type: 'assistant', uuid: 'a1' },
    { type: 'user', uuid: 'tr_wf' },
  ];

  const list1 = await listSessionArtifacts({ sessionId: sid, projectHash: WS_HASH, sdkRead: mockSdkRead });
  const ids1 = list1.artifacts.map((a) => a.id);
  assert.equal(ids1.includes(fileArtifactId(activeSubFile)), true);
  assert.equal(ids1.includes(fileArtifactId(abandonedSubFile)), false, '废弃分支子代理 0 泄露');
  const activeArt = list1.artifacts.find((a) => a.id === fileArtifactId(activeSubFile));
  assert.equal(activeArt.versions[0].turnUuid, 'u1', '子代理产物绑定发起主回合 turnUuid');
  assert.equal(activeArt.versions[0].subagent, 'active1');

  // 首次查询缓存后：1) 向已有活跃子代理追加新写入；2) 新诞生 workflows/wf_active1/agent-w1.jsonl
  fs.appendFileSync(
    path.join(subDir, 'agent-active1.jsonl'),
    `${JSON.stringify(mkAssistant('sa2', 'sa1', [
      { type: 'tool_use', id: 'sw3', name: 'Write', input: { file_path: lateSubFile, content: '# Appended Sub\n' } },
    ], '2026-12-23T09:02:00.000Z'))}\n`,
  );
  const wfDir = path.join(subDir, 'workflows', 'wf_active1');
  fs.mkdirSync(wfDir, { recursive: true });
  writeJsonl(path.join(wfDir, 'agent-w1.jsonl'), [
    mkAssistant('wa1', null, [
      { type: 'tool_use', id: 'wfw1', name: 'Write', input: { file_path: wfSubFile, content: '# WF Sub\n' } },
    ], '2026-12-23T09:02:10.000Z'),
  ]);

  const list2 = await listSessionArtifacts({ sessionId: sid, projectHash: WS_HASH, sdkRead: mockSdkRead });
  const ids2 = list2.artifacts.map((a) => a.id);
  assert.equal(ids2.includes(fileArtifactId(lateSubFile)), true, '子代理追加写入立即可见');
  assert.equal(ids2.includes(fileArtifactId(wfSubFile)), true, '新建 workflows 子目录及转写立即可见');
});

await check('E4-9 (B-06c): 敏感凭据不可变 forbiddenArtifactIds 恒 403 + 动态符号链不污染静态缓存', async () => {
  clearArtifactsCache();
  const sid = nextSid();
  const normalFile = path.join(WS, 'normal-switch.md');
  fs.writeFileSync(normalFile, '# Safe\n');

  const forbiddenPaths = [
    path.join(WS, '.env'),
    path.join(WS, '.env.local'),
    path.join(WS, 'cert.pem'),
    path.join(WS, '.git-credentials'),
    path.join(HOME, '.ssh', 'config'),
    SETTINGS_JSON_PATH,
    path.join(WS, 'CON.tar.gz'),
  ];

  const blocks = [
    { type: 'tool_use', id: 'ok1', name: 'Write', input: { file_path: normalFile, content: '# Safe\n' } },
    ...forbiddenPaths.map((fp, i) => ({
      type: 'tool_use', id: `sec${i}`, name: 'Write', input: { file_path: fp, content: 'TOP_SECRET=1\n' },
    })),
  ];

  writeJsonl(path.join(WS_PROJ_DIR, `${sid}.jsonl`), [
    mkUser('u1', null, '写入若干敏感文件', '2026-12-23T09:00:00.000Z'),
    mkAssistant('a1', 'u1', blocks, '2026-12-23T09:01:00.000Z'),
  ]);

  const list1 = await listSessionArtifacts({ sessionId: sid, projectHash: WS_HASH, sdkRead: async () => null });
  assert.equal(list1.artifacts.length, 1);
  assert.equal(list1.artifacts[0].id, fileArtifactId(normalFile));

  for (const fp of forbiddenPaths) {
    const aid = fileArtifactId(fp);
    await assert.rejects(
      () => getSessionArtifactVersion({ sessionId: sid, projectHash: WS_HASH, artifactId: aid, version: 1, sdkRead: async () => null }),
      (e) => e.status === 403 && e.code === 'ARTIFACT_FORBIDDEN',
      `detail must 403 for ${fp}`,
    );
    await assert.rejects(
      () => getSessionArtifactDiff({ sessionId: sid, projectHash: WS_HASH, artifactId: aid, fromVersion: 1, toVersion: 1, sdkRead: async () => null }),
      (e) => e.status === 403 && e.code === 'ARTIFACT_FORBIDDEN',
      `diff must 403 for ${fp}`,
    );
  }

  // 动态将缓存中已有的普通文件替换为指向 ~/.claude/settings.json 的符号链
  fs.unlinkSync(normalFile);
  fs.symlinkSync(SETTINGS_JSON_PATH, normalFile);
  const normalAid = fileArtifactId(normalFile);

  const listDyn = await listSessionArtifacts({ sessionId: sid, projectHash: WS_HASH, sdkRead: async () => null });
  assert.equal(listDyn.artifacts.length, 0, '动态符号链当次列表必须隐藏');
  await assert.rejects(
    () => getSessionArtifactVersion({ sessionId: sid, projectHash: WS_HASH, artifactId: normalAid, version: 1, sdkRead: async () => null }),
    (e) => e.status === 403 && e.code === 'ARTIFACT_FORBIDDEN',
  );
  await assert.rejects(
    () => getSessionArtifactDiff({ sessionId: sid, projectHash: WS_HASH, artifactId: normalAid, fromVersion: 1, toVersion: 1, sdkRead: async () => null }),
    (e) => e.status === 403 && e.code === 'ARTIFACT_FORBIDDEN',
  );

  // 恢复普通文件：绝不被静态缓存永久锁死 403！
  fs.unlinkSync(normalFile);
  fs.writeFileSync(normalFile, '# Safe\n');
  const listRestored = await listSessionArtifacts({ sessionId: sid, projectHash: WS_HASH, sdkRead: async () => null });
  assert.equal(listRestored.artifacts.length, 1, '恢复普通文件后应重新可见，静态缓存未被污染');
  const detRestored = await getSessionArtifactVersion({ sessionId: sid, projectHash: WS_HASH, artifactId: normalAid, version: 1, sdkRead: async () => null });
  assert.equal(detRestored.ok, true);
});

await check('E4-10 (B-01b / B-07a/b): 源码全过滤无 codeArtifactCount + 200 条配额截断 + 100 版截断 + 512 KiB oversized 截断 + 二进制/FIFO 不挂起', async () => {
  clearArtifactsCache();
  const sid = nextSid();
  const plansDir = path.join(CLAUDE_DIR, 'plans');
  fs.mkdirSync(plansDir, { recursive: true });
  const earlyBlocks = [];
  // 210 个 .js 代码文件（全部被收敛规则过滤）
  for (let i = 0; i < 210; i++) {
    earlyBlocks.push({
      type: 'tool_use',
      id: `js-${i}`,
      name: 'Write',
      input: { file_path: path.join(WS, 'src', `mod-${i}.js`), content: `export const x = ${i};\n` },
    });
  }
  // 205 个新建 .md 交付文档（早期时间戳，用于触发 200 条截断）
  for (let i = 0; i < 205; i++) {
    earlyBlocks.push({
      type: 'tool_use',
      id: `bulk-md-${i}`,
      name: 'Write',
      input: { file_path: path.join(WS, 'docs', `note-${String(i).padStart(3, '0')}.md`), content: `# Note ${i}\n` },
    });
  }

  const latestBlocks = [];
  // 2 份 .md 文档 + 1 份计划书（较晚时间戳，确保位居前 200 条）
  const bigMdPath = path.join(WS, 'docs', 'big.md');
  const bigText = '汉'.repeat(200_000); // ~600 KB UTF-8 (> 512 KiB)
  latestBlocks.push({ type: 'tool_use', id: 'md-1', name: 'Write', input: { file_path: bigMdPath, content: bigText } });
  latestBlocks.push({ type: 'tool_use', id: 'md-2', name: 'Write', input: { file_path: path.join(WS, 'docs', 'small.md'), content: '# Small\n' } });
  latestBlocks.push({ type: 'tool_use', id: 'pl-1', name: 'ExitPlanMode', input: { plan: '# 核心计划\n内容' } });

  // 105 个版本的单文件 → versionsTruncated = true 且仅留最新 100 版
  const manyVerFile = path.join(WS, 'docs', 'many.md');
  for (let v = 1; v <= 105; v++) {
    latestBlocks.push({ type: 'tool_use', id: `mv-${v}`, name: 'Write', input: { file_path: manyVerFile, content: `v=${v}\n` } });
  }

  // 指向含 NUL 二进制盘面的断链 Edit（置于 plans 目录验证层 2 NUL 保护）→ 降级 patch-only 不吐乱码
  const binMdPath = path.join(plansDir, 'fake-bin.md');
  fs.writeFileSync(binMdPath, Buffer.from([0x61, 0x00, 0x62, 0x63]));
  latestBlocks.push({ type: 'tool_use', id: 'bin-e1', name: 'Edit', input: { file_path: binMdPath, old_string: 'x', new_string: 'y' } });

  writeJsonl(path.join(WS_PROJ_DIR, `${sid}.jsonl`), [
    mkUser('u1', null, '大批量写入', '2026-12-23T09:00:00.000Z'),
    mkAssistant('a1', 'u1', earlyBlocks, '2026-12-23T09:01:00.000Z'),
    mkUser('u2', 'a1', '写入最新交付物', '2026-12-23T09:05:00.000Z'),
    mkAssistant('a2', 'u2', latestBlocks, '2026-12-23T09:06:00.000Z'),
  ]);

  const list = await listSessionArtifacts({ sessionId: sid, projectHash: WS_HASH, sdkRead: async () => null });
  assert.equal('codeArtifactCount' in list, false, '响应不得再包含 codeArtifactCount 字段');
  assert.equal(list.artifacts.some((a) => a.category === 'code'), false, '列表不得包含任何 code 分类制品');
  assert.equal(list.totalCount, 200);
  assert.equal(list.truncated, true);
  assert.ok(list.artifacts.some((a) => a.id === PLAN_ARTIFACT_ID), '最新计划书应保留在前 200 条');
  assert.ok(list.artifacts.some((a) => a.id === fileArtifactId(bigMdPath)), '最新大文档应保留在前 200 条');

  const manyDto = list.artifacts.find((a) => a.id === fileArtifactId(manyVerFile));
  assert.ok(manyDto);
  assert.equal(manyDto.versionsTruncated, true);
  assert.equal(manyDto.versionCount, 100);
  assert.equal(manyDto.latestVersion, 105);
  assert.equal(manyDto.versions[0].version, 6);
  assert.equal(manyDto.versions[99].version, 105);

  const bigDet = await getSessionArtifactVersion({ sessionId: sid, projectHash: WS_HASH, artifactId: fileArtifactId(bigMdPath), version: 1, sdkRead: async () => null });
  assert.equal(bigDet.oversized, true);
  assert.equal(bigDet.truncated, true);
  assert.ok(Buffer.byteLength(bigDet.content, 'utf-8') <= MAX_DETAIL_CONTENT_BYTES);
  assert.equal(bigDet.content.includes('\uFFFD'), false, 'UTF-8 安全截断不产生替换乱码字符');

  const binDet = await getSessionArtifactVersion({ sessionId: sid, projectHash: WS_HASH, artifactId: fileArtifactId(binMdPath), version: 1, sdkRead: async () => null });
  assert.equal(binDet.snapshotQuality, 'patch-only');
  assert.equal(binDet.content, null);
  fs.rmSync(binMdPath, { force: true });

  // 缓存统计检查（全局 <= 32 MiB）
  const stats = getArtifactsCacheStats();
  assert.ok(stats.totalBytes <= 32 * 1024 * 1024);
});

// ── 3. HTTP 安全路由全覆盖测试 ────────────────────────────────────────────────────
console.log('[3. HTTP 安全路由：artifacts / export / files/reveal]');

await check('REST 参数校验与错误契约（400 / 404 / 422 / 零路径泄露）', async () => {
  const missingSid = '00000000-0000-4000-8000-000000009999';
  const rBadSid = await call('GET', `/api/sessions/not-a-uuid/artifacts?projectHash=${WS_HASH}`);
  assert.equal(rBadSid.status, 400);
  assert.equal(rBadSid.body.code, 'ARTIFACT_INVALID_PARAM');

  const rNoHash = await call('GET', `/api/sessions/${missingSid}/artifacts`);
  assert.equal(rNoHash.status, 400);
  assert.equal(rNoHash.body.code, 'ARTIFACT_INVALID_PARAM');

  // r306: includeCode 参数已移除，传入多余未识别查询参数无害忽略（不会因此返 400）
  const rExtraParam = await call('GET', `/api/sessions/${missingSid}/artifacts?projectHash=${WS_HASH}&includeCode=2`);
  assert.equal(rExtraParam.status, 404);
  assert.equal(rExtraParam.body.code, 'ARTIFACT_SESSION_NOT_FOUND');

  const r404List = await call('GET', `/api/sessions/${missingSid}/artifacts?projectHash=${WS_HASH}`);
  assert.equal(r404List.status, 404);
  assert.equal(r404List.body.code, 'ARTIFACT_SESSION_NOT_FOUND');

  const r404Ver = await call('GET', `/api/sessions/${missingSid}/artifacts/plan:session/versions/1?projectHash=${WS_HASH}`);
  assert.equal(r404Ver.status, 404);
  assert.equal(r404Ver.body.code, 'ARTIFACT_SESSION_NOT_FOUND');

  const r404Diff = await call('GET', `/api/sessions/${missingSid}/artifacts/plan:session/diff?projectHash=${WS_HASH}&from=1&to=2`);
  assert.equal(r404Diff.status, 404);
  assert.equal(r404Diff.body.code, 'ARTIFACT_SESSION_NOT_FOUND');

  const rBadVer = await call('GET', `/api/sessions/${missingSid}/artifacts/plan:session/versions/0?projectHash=${WS_HASH}`);
  assert.equal(rBadVer.status, 400);
  assert.equal(rBadVer.body.code, 'ARTIFACT_INVALID_PARAM');

  const rBadAid = await call('GET', `/api/sessions/${missingSid}/artifacts/file:bad..id/versions/1?projectHash=${WS_HASH}`);
  assert.equal(rBadAid.status, 400);
  assert.equal(rBadAid.body.code, 'ARTIFACT_INVALID_PARAM');
});

await check('POST /api/artifacts/export (B-07c): 413 / 400 / 403 / 504 / 白名单后缀定型 / 防符号链覆写凭据 / 局域网锁 $HOME', async () => {
  // 1) 超 1 MiB → 413
  const rTooLarge = await call('POST', '/api/artifacts/export', { content: 'a'.repeat(1024 * 1024 + 1), fileName: 'big.md' });
  assert.equal(rTooLarge.status, 413);
  assert.equal(rTooLarge.body.code, 'ARTIFACT_EXPORT_TOO_LARGE');

  // 2) 相对 targetPath / 含 .. / 直接父目录不存在 → 400
  const rRel = await call('POST', '/api/artifacts/export', { content: 'hi', targetPath: 'relative/a.md' });
  assert.equal(rRel.status, 400);
  assert.equal(rRel.body.code, 'ARTIFACT_EXPORT_INVALID_PARAM');

  const rDots = await call('POST', '/api/artifacts/export', { content: 'hi', targetPath: `${WS}/sub/../a.md` });
  assert.equal(rDots.status, 400);
  assert.equal(rDots.body.code, 'ARTIFACT_EXPORT_INVALID_PARAM');

  const rWinLongDots = await call('POST', '/api/artifacts/export', { content: 'hi', targetPath: '\\\\?\\C:\\Proj\\..\\a.md' });
  assert.equal(rWinLongDots.status, 400);
  assert.equal(rWinLongDots.body.code, 'ARTIFACT_EXPORT_INVALID_PARAM');

  const rNoParent = await call('POST', '/api/artifacts/export', { content: 'hi', targetPath: path.join(WS, 'not-exist-dir', 'a.md') });
  assert.equal(rNoParent.status, 400);
  assert.equal(rNoParent.body.code, 'ARTIFACT_EXPORT_INVALID_PARAM');

  // 已存在无扩展名目录（如 ~/Downloads）作为 targetPath → 400 且绝不在同级新建 Downloads.txt
  const existDir = path.join(WS, 'existing-dir');
  fs.mkdirSync(existDir, { recursive: true });
  const rExistDir = await call('POST', '/api/artifacts/export', { content: 'hi', targetPath: existDir });
  assert.equal(rExistDir.status, 400);
  assert.equal(rExistDir.body.code, 'ARTIFACT_EXPORT_INVALID_PARAM');
  assert.equal(fs.existsSync(`${existDir}.txt`), false, '不得在目录同级误建 .txt 文件');

  // 3) 隐藏点文件名 / 高危隐藏目录子树 / UNC / ADS / 保留名 → 403
  for (const tp of [
    path.join(WS, '.zshrc'),
    path.join(WS, '.env'),
    path.join(HOME, '.claude', 'pwn.md'),
    path.join(HOME, '.ssh', 'pwn.md'),
    path.join(WS, '.git', 'hooks.md'),
    path.join(WS, '.vscode', 'tasks.json'),
    '\\\\host\\share\\a.md',
    path.join(WS, 'doc.md:stream'),
    path.join(WS, 'CON.tar.gz'),
  ]) {
    const r = await call('POST', '/api/artifacts/export', { content: 'bad', targetPath: tp });
    assert.equal(r.status, 403, `expected 403 for ${tp}, got ${r.status} ${r.text}`);
    assert.equal(r.body.code, 'ARTIFACT_EXPORT_FORBIDDEN');
    assert.equal(r.text.includes(TMP), false, `no path leak on 403 for ${tp}`);
  }

  // 4) 本机 targetPath 符号链指向 ~/.claude/settings.json → 403 且凭据文件零变更！
  const downloads = path.join(HOME, 'Downloads');
  fs.mkdirSync(downloads, { recursive: true });
  const symExport = path.join(downloads, 'a.md');
  fs.symlinkSync(SETTINGS_JSON_PATH, symExport);
  const rSym = await call('POST', '/api/artifacts/export', { content: 'OVERWRITTEN', targetPath: symExport });
  assert.equal(rSym.status, 403);
  assert.equal(rSym.body.code, 'ARTIFACT_EXPORT_FORBIDDEN');
  assert.equal(fs.readFileSync(SETTINGS_JSON_PATH, 'utf8'), SETTINGS_ORIG, 'settings.json 必须零变更');

  // 5) 局域网来源导出到 $HOME 之外 → 403
  const rLan = await call('POST', '/api/artifacts/export', { content: 'hi', targetPath: path.join(WS, 'lan-out.md') }, { host: '192.168.1.9:6677' });
  assert.equal(rLan.status, 403);
  assert.equal(rLan.body.code, 'ARTIFACT_EXPORT_FORBIDDEN');

  // 6) 祖先 realpath 超时 → 504 fail-closed
  const rTimeout = await call('POST', '/api/timeout-test/artifacts/export', { content: 'hi', targetPath: path.join(WS, 'slow.md') });
  assert.equal(rTimeout.status, 504);
  assert.equal(rTimeout.body.code, 'ARTIFACT_EXPORT_TIMEOUT');

  // 7) 纯白名单后缀定型：.sh / 无后缀追加 .txt；.MD 大小写保留；返回实际 path
  const rSh = await call('POST', '/api/artifacts/export', { content: 'echo 1', targetPath: path.join(WS, 'run.sh') });
  assert.equal(rSh.status, 200, rSh.text);
  assert.equal(rSh.body.path, path.join(WS, 'run.sh.txt'));
  assert.equal(fs.readFileSync(rSh.body.path, 'utf8'), 'echo 1');

  const rNoExt = await call('POST', '/api/artifacts/export', { content: 'plain', targetPath: path.join(WS, 'README') });
  assert.equal(rNoExt.status, 200);
  assert.equal(rNoExt.body.path, path.join(WS, 'README.txt'));

  const rUpperMd = await call('POST', '/api/artifacts/export', { content: '# Upper', targetPath: path.join(WS, 'NOTES.MD') });
  assert.equal(rUpperMd.status, 200);
  assert.equal(rUpperMd.body.path, path.join(WS, 'NOTES.MD'));

  // 8) 未传 targetPath 自动建 ~/Downloads 并清洗文件名（含保留名与可执行后缀）
  fs.rmSync(downloads, { recursive: true, force: true });
  const rDef = await call('POST', '/api/artifacts/export', { content: 'hello', fileName: 'CON.command' });
  assert.equal(rDef.status, 200, rDef.text);
  assert.equal(path.basename(rDef.body.path), 'artifact_CON.command.txt');
  assert.equal(fs.readFileSync(rDef.body.path, 'utf8'), 'hello');

  // 9) 畸形 JSON 经 artifactsBodyErrorHandler 返 400 ARTIFACT_EXPORT_INVALID_PARAM
  const rMalformed = await call('POST', '/api/artifacts/export', undefined, { rawBody: '{bad json' });
  assert.equal(rMalformed.status, 400);
  assert.equal(rMalformed.body.code, 'ARTIFACT_EXPORT_INVALID_PARAM');
});

await check('POST /api/files/reveal (B-06b): 403 / 400 / 404 / FIFO 非普通文件 / 合法 v1..v2.md 校验 / 零路径回显', async () => {
  // 越界符号链
  const escapeLink = path.join(WS, 'escape.md');
  fs.symlinkSync(path.join(OUTSIDE, 'secret.md'), escapeLink);
  // 受保护凭据
  const envFile = path.join(WS, '.env');
  fs.writeFileSync(envFile, 'KEY=1\n');
  // 合法文件名 v1..v2.md（检查不因双点号被误杀）
  const v1v2 = path.join(WS, 'v1..v2.md');
  fs.writeFileSync(v1v2, '# ok\n');

  const expectCode = async (p, status, code) => {
    const r = await call('POST', '/api/files/reveal', { path: p });
    assert.equal(r.status, status, `path=${p} expected ${status} got ${r.status} ${r.text}`);
    assert.equal(r.body?.code, code, `path=${p} expected ${code} got ${r.text}`);
    assert.equal(r.text.includes(TMP), false, `reveal error leaked TMP for ${p}: ${r.text}`);
  };

  await expectCode(path.join(OUTSIDE, 'secret.md'), 403, 'FILE_REVEAL_FORBIDDEN');
  await expectCode(escapeLink, 403, 'FILE_REVEAL_FORBIDDEN');
  await expectCode(envFile, 403, 'FILE_REVEAL_FORBIDDEN');
  await expectCode(SETTINGS_JSON_PATH, 403, 'FILE_REVEAL_FORBIDDEN');
  await expectCode('\\\\host\\share\\a.md', 403, 'FILE_REVEAL_FORBIDDEN');
  await expectCode('\\\\?\\UNC\\host\\share\\a.md', 403, 'FILE_REVEAL_FORBIDDEN');
  await expectCode(path.join(WS, 'doc.md:stream'), 403, 'FILE_REVEAL_FORBIDDEN');
  await expectCode(path.join(WS, 'CON.tar.gz'), 403, 'FILE_REVEAL_FORBIDDEN');
  await expectCode(path.join(WS, 'NUL.a.b'), 403, 'FILE_REVEAL_FORBIDDEN');

  await expectCode('relative/spec.md', 400, 'FILE_REVEAL_INVALID_PATH');
  await expectCode(`${WS}/../outside/secret.md`, 400, 'FILE_REVEAL_INVALID_PATH');
  await expectCode('\\\\?\\C:\\Proj\\..\\a.md', 400, 'FILE_REVEAL_INVALID_PATH');
  await expectCode(WS, 400, 'FILE_REVEAL_NOT_REGULAR_FILE');
  await expectCode(path.join(WS, 'definitely-missing.md'), 404, 'FILE_REVEAL_NOT_FOUND');

  // POSIX FIFO 命名管道：立即返回 400 FILE_REVEAL_NOT_REGULAR_FILE，绝不挂起
  if (process.platform !== 'win32') {
    const fifoPath = path.join(WS, 'test-pipe.fifo');
    execFileSync('mkfifo', [fifoPath]);
    await expectCode(fifoPath, 400, 'FILE_REVEAL_NOT_REGULAR_FILE');
  }

  // 确认 v1..v2.md 通过全部路径预检（不因双点号被误判为 .. 段）
  assert.equal(hasUnsafeDotSegments(v1v2), false);
  assert.equal(hasWindowsReservedOrAds(v1v2), false);
  assert.equal(isProtectedArtifactPath(v1v2), false);
  assert.equal(hasHighRiskHiddenDirSegment(v1v2), false);
});

// ── 4. R1 检出缺陷回归测试（BUG-PKG1-01 / 02 / 03）────────────────────────────────
console.log('[4. R1 缺陷回归：超 16 MiB 缓存标记 / 单飞 AbortSignal 隔离 / reveal 403 侧信道]');

await check('BUG-PKG1-01: >16 MiB 大会话连续多次详情与 diff 均返回完整正文与差异，不污染缓存为 content: null / 422', async () => {
  clearArtifactsCache();
  const sid = nextSid();
  // 20 份各 ~450 KiB ASCII 文档：每份 content + diffFromPrev UTF-16 约 1.8 MiB，合计 > 36 MiB（远超 16 MiB 单会话上限）
  const chunkBase = 'L'.repeat(450_000);
  const blocks = [];
  const targetDoc = path.join(WS, 'docs', 'huge-target.md');
  blocks.push({ type: 'tool_use', id: 'ht-v1', name: 'Write', input: { file_path: targetDoc, content: '# Target v1\nalpha\n' } });
  blocks.push({ type: 'tool_use', id: 'ht-v2', name: 'Edit', input: { file_path: targetDoc, old_string: 'alpha', new_string: 'beta' } });
  for (let i = 0; i < 20; i++) {
    blocks.push({
      type: 'tool_use',
      id: `bulk-${i}`,
      name: 'Write',
      input: { file_path: path.join(WS, 'docs', `bulk-${i}.md`), content: `# Bulk ${i}\n${chunkBase}\n` },
    });
  }
  writeJsonl(path.join(WS_PROJ_DIR, `${sid}.jsonl`), [
    mkUser('u1', null, '写入超 16 MiB 大会话', '2026-12-23T09:00:00.000Z'),
    mkAssistant('a1', 'u1', blocks, '2026-12-23T09:01:00.000Z'),
  ]);

  const aid = fileArtifactId(targetDoc);
  // 第 1 次详情请求（触发 >16 MiB 剥离写 metaCopy 进缓存）
  const det1 = await getSessionArtifactVersion({ sessionId: sid, projectHash: WS_HASH, artifactId: aid, version: 2, sdkRead: async () => null });
  assert.equal(det1.snapshotQuality, 'full');
  assert.equal(det1.content, '# Target v1\nbeta\n');
  // 验证缓存内主池字节为 0（未超 16 MiB 缓存红线）
  assert.equal(getArtifactsCacheStats().mainPayloadBytes, 0, '超 16 MiB 单会话不应驻留正文与 diff');

  // 第 2 次详情请求（回归点：必须识别 payloadEvicted=true 按需重算，绝不返回 content: null）
  const det2 = await getSessionArtifactVersion({ sessionId: sid, projectHash: WS_HASH, artifactId: aid, version: 2, sdkRead: async () => null });
  assert.equal(det2.snapshotQuality, 'full');
  assert.equal(det2.content, '# Target v1\nbeta\n');

  // 第 3 次跨版本 diff（回归点：绝不因 metaCopy 全 null 误报 422 ARTIFACT_DIFF_UNAVAILABLE）
  const diffRes = await getSessionArtifactDiff({ sessionId: sid, projectHash: WS_HASH, artifactId: aid, fromVersion: 1, toVersion: 2, sdkRead: async () => null });
  assert.equal(diffRes.ok, true);
  assert.match(diffRes.diff, /-alpha/);
  assert.match(diffRes.diff, /\+beta/);
});

await check('BUG-PKG1-02: 单飞并发请求 A 中途 abort 仅取消 A，同行请求 B 仍正常完成（以及全员取消才中止共享构建）', async () => {
  clearArtifactsCache();
  const sid = nextSid();
  const docPath = path.join(WS, 'docs', 'singleflight.md');
  writeJsonl(path.join(WS_PROJ_DIR, `${sid}.jsonl`), [
    mkUser('u1', null, '并发单飞测试', '2026-12-23T09:00:00.000Z'),
    mkAssistant('a1', 'u1', [
      { type: 'tool_use', id: 'sf1', name: 'Write', input: { file_path: docPath, content: '# Singleflight OK\n' } },
    ], '2026-12-23T09:01:00.000Z'),
  ]);

  let sdkCalls = 0;
  let releaseSdk = null;
  const slowSdkRead = () => new Promise((resolve) => {
    sdkCalls += 1;
    releaseSdk = () => resolve([{ type: 'user', uuid: 'u1' }, { type: 'assistant', uuid: 'a1' }]);
  });

  const acA = new AbortController();
  const acB = new AbortController();
  const pA = listSessionArtifacts({ sessionId: sid, projectHash: WS_HASH, signal: acA.signal, sdkRead: slowSdkRead });
  const pB = listSessionArtifacts({ sessionId: sid, projectHash: WS_HASH, signal: acB.signal, sdkRead: slowSdkRead });

  // 等两者都进入单飞等待（slowSdkRead 只被调用 1 次）
  for (let i = 0; i < 50 && !releaseSdk; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(sdkCalls, 1, '并发请求应单飞合并为 1 次构建');

  // 取消首个请求 A
  acA.abort();
  await assert.rejects(() => pA, (e) => e?.name === 'AbortError' || e?.code === 'ABORT_ERR');

  // 放行共享构建：请求 B 必须正常完成，不受 A 取消波及
  releaseSdk();
  const resB = await pB;
  assert.equal(resB.ok, true);
  assert.equal(resB.artifacts.length, 1);
  assert.equal(resB.artifacts[0].id, fileArtifactId(docPath));
  assert.equal(getArtifactsCacheStats().inflightCount, 0);

  // HTTP 路由层同样验证：真实并发两请求，首个中途断开 destroy，同行请求仍正常 200 返回不挂死
  clearArtifactsCache();
  const httpReqA = http.request({
    host: '127.0.0.1',
    port,
    path: `/api/sessions/${sid}/artifacts?projectHash=${WS_HASH}`,
    method: 'GET',
  });
  httpReqA.on('error', () => {});
  httpReqA.end();
  const httpResBPromise = call('GET', `/api/sessions/${sid}/artifacts?projectHash=${WS_HASH}`);
  httpReqA.destroy();
  const httpResB = await httpResBPromise;
  assert.equal(httpResB.status, 200, httpResB.text);
  assert.equal(httpResB.body?.ok, true);
  assert.equal(httpResB.body?.artifacts?.length, 1);
});

await check('BUG-PKG1-03: POST /api/files/reveal 对不存在的受保护凭据恒返 403 FILE_REVEAL_FORBIDDEN（消除 403/404 存在性侧信道）', async () => {
  // 清理前一用例创建的 $WS/.env，精确覆盖不存在的 $WS/.env 场景
  fs.rmSync(path.join(WS, '.env'), { force: true });
  const missingCredentials = [
    path.join(HOME, '.ssh', 'id_rsa'),
    path.join(WS, '.env'),
    path.join(WS, '.env.never-created'),
    path.join(CLAUDE_DIR, '.credentials.json'),
    path.join(HOME, '.aws', 'credentials'),
    path.join(WS, 'nonexistent-key.pem'),
  ];
  for (const fp of missingCredentials) {
    assert.equal(fs.existsSync(fp), false, `前置断言：${fp} 不应存在`);
    const r = await call('POST', '/api/files/reveal', { path: fp });
    assert.equal(r.status, 403, `不存在的凭据路径 ${fp} 应恒返 403 而非 404，实际 ${r.status} ${r.text}`);
    assert.equal(r.body?.code, 'FILE_REVEAL_FORBIDDEN');
    assert.equal(r.text.includes(TMP), false, `403 响应不得泄露路径: ${r.text}`);
  }
  // 同时确保不存在的普通文件仍正常返回 404 FILE_REVEAL_NOT_FOUND
  const rNormalMissing = await call('POST', '/api/files/reveal', { path: path.join(WS, 'ordinary-missing.md') });
  assert.equal(rNormalMissing.status, 404);
  assert.equal(rNormalMissing.body?.code, 'FILE_REVEAL_NOT_FOUND');
});

await check('R1-SEC-01: 中间父目录偷换为指向 ~/.ssh / ~/.claude / 工作区外的符号链实时隐藏并返 403，恢复后复原', async () => {
  clearArtifactsCache();
  const sid = nextSid();
  const subDir = path.join(WS, 'sub-parent-swap');
  const subBackup = path.join(WS, 'sub-parent-swap-orig');
  const targetFile = path.join(subDir, 'report.md');
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(targetFile, '# v2\n');
  // 也在 OUTSIDE 与 CLAUDE_DIR 放置同名文件，验证 lst.isFile() 走 realpath + checkWorkspacePath / 高危根拦截
  fs.writeFileSync(path.join(OUTSIDE, 'report.md'), '# outside\n');
  fs.writeFileSync(path.join(CLAUDE_DIR, 'report.md'), '# claude internal\n');
  // 也在 ~/.ssh 放置普通同名 .md 与缺失 report.md，分别覆盖 lst.isFile() 与 ENOENT 双分支
  const sshDocTarget = path.join(subDir, 'notes.md');
  fs.writeFileSync(sshDocTarget, '# ok v1\n');
  fs.writeFileSync(path.join(HOME, '.ssh', 'notes.md'), '# ssh secret\n');

  writeJsonl(path.join(WS_PROJ_DIR, `${sid}.jsonl`), [
    mkUser('u1', null, '写入 sub-parent-swap/report.md 与 notes.md', '2026-12-23T09:00:00.000Z'),
    mkAssistant('a1', 'u1', [
      { type: 'tool_use', id: 'p1', name: 'Write', input: { file_path: targetFile, content: '# v1\n' } },
      { type: 'tool_use', id: 'p1b', name: 'Write', input: { file_path: sshDocTarget, content: '# ok v1\n' } },
    ], '2026-12-23T09:01:00.000Z'),
    mkUser('u2', 'a1', '修改 report.md', '2026-12-23T09:02:00.000Z'),
    mkAssistant('a2', 'u2', [
      { type: 'tool_use', id: 'p2', name: 'Edit', input: { file_path: targetFile, old_string: '# v1', new_string: '# v2' } },
    ], '2026-12-23T09:03:00.000Z'),
  ]);

  const aid = fileArtifactId(targetFile);
  const aidDoc = fileArtifactId(sshDocTarget);

  // 基线：真实目录时列表可见，详情与 diff 均可访问
  const baseList = await listSessionArtifacts({ sessionId: sid, projectHash: WS_HASH, sdkRead: async () => null });
  assert.ok(baseList.artifacts.some((a) => a.id === aid && a.existsOnDisk === true), '基线 report.md 应可见且 existsOnDisk=true');
  assert.ok(baseList.artifacts.some((a) => a.id === aidDoc && a.existsOnDisk === true), '基线 notes.md 应可见且 existsOnDisk=true');
  const baseDet = await getSessionArtifactVersion({ sessionId: sid, projectHash: WS_HASH, artifactId: aid, version: 2, sdkRead: async () => null });
  assert.equal(baseDet.ok, true);
  assert.equal(baseDet.content, '# v2\n');
  const baseDiff = await getSessionArtifactDiff({ sessionId: sid, projectHash: WS_HASH, artifactId: aid, fromVersion: 1, toVersion: 2, sdkRead: async () => null });
  assert.equal(baseDiff.ok, true);

  const swapTargets = [
    { label: '~/.claude（存在同名 report.md，命中 lst.isFile()+realpath）', target: CLAUDE_DIR },
    { label: '~/.ssh（存在 notes.md 命中 lst.isFile()、无 report.md 命中父目录 ENOENT 复核）', target: path.join(HOME, '.ssh') },
    { label: '工作区外目录 OUTSIDE（存在同名 report.md，命中 checkWorkspacePath 403）', target: OUTSIDE },
  ];

  fs.renameSync(subDir, subBackup);
  try {
    for (const { label, target } of swapTargets) {
      fs.rmSync(subDir, { force: true });
      fs.symlinkSync(target, subDir);

      // 服务层：列表动态隐藏，详情与 diff 均返 403 ARTIFACT_FORBIDDEN
      const swList = await listSessionArtifacts({ sessionId: sid, projectHash: WS_HASH, sdkRead: async () => null });
      assert.equal(swList.artifacts.some((a) => a.id === aid), false, `偷换父目录为 ${label} 后列表应隐藏 report.md`);
      assert.equal(swList.artifacts.some((a) => a.id === aidDoc), false, `偷换父目录为 ${label} 后列表应隐藏 notes.md`);

      await assert.rejects(
        () => getSessionArtifactVersion({ sessionId: sid, projectHash: WS_HASH, artifactId: aid, version: 2, sdkRead: async () => null }),
        (err) => err?.status === 403 && err?.code === 'ARTIFACT_FORBIDDEN',
        `偷换父目录为 ${label} 后 report.md 详情应返 403 ARTIFACT_FORBIDDEN`,
      );
      await assert.rejects(
        () => getSessionArtifactVersion({ sessionId: sid, projectHash: WS_HASH, artifactId: aidDoc, version: 1, sdkRead: async () => null }),
        (err) => err?.status === 403 && err?.code === 'ARTIFACT_FORBIDDEN',
        `偷换父目录为 ${label} 后 notes.md 详情应返 403 ARTIFACT_FORBIDDEN`,
      );
      await assert.rejects(
        () => getSessionArtifactDiff({ sessionId: sid, projectHash: WS_HASH, artifactId: aid, fromVersion: 1, toVersion: 2, sdkRead: async () => null }),
        (err) => err?.status === 403 && err?.code === 'ARTIFACT_FORBIDDEN',
        `偷换父目录为 ${label} 后 diff 应返 403 ARTIFACT_FORBIDDEN`,
      );

      // HTTP 路由层同步校验 403 且零泄露真实路径
      const rHttp = await call('GET', `/api/sessions/${sid}/artifacts/${aid}/versions/2?projectHash=${WS_HASH}`);
      assert.equal(rHttp.status, 403, `HTTP 详情在 ${label} 时应返 403`);
      assert.equal(rHttp.body?.code, 'ARTIFACT_FORBIDDEN');
      assert.equal(rHttp.text.includes(TMP), false, `HTTP 403 不得泄露路径: ${rHttp.text}`);
    }
  } finally {
    fs.rmSync(subDir, { force: true });
    fs.renameSync(subBackup, subDir);
    fs.rmSync(path.join(CLAUDE_DIR, 'report.md'), { force: true });
  }

  // 恢复真实目录后：静态缓存未被污染，列表/详情/diff 立即可正常访问
  const restoredList = await listSessionArtifacts({ sessionId: sid, projectHash: WS_HASH, sdkRead: async () => null });
  assert.ok(restoredList.artifacts.some((a) => a.id === aid && a.existsOnDisk === true), '恢复真实目录后列表应立即重新可见');
  assert.ok(restoredList.artifacts.some((a) => a.id === aidDoc && a.existsOnDisk === true), '恢复真实目录后 notes.md 应立即重新可见');
  const restoredDet = await getSessionArtifactVersion({ sessionId: sid, projectHash: WS_HASH, artifactId: aid, version: 2, sdkRead: async () => null });
  assert.equal(restoredDet.content, '# v2\n');
  const restoredDiff = await getSessionArtifactDiff({ sessionId: sid, projectHash: WS_HASH, artifactId: aid, fromVersion: 1, toVersion: 2, sdkRead: async () => null });
  assert.equal(restoredDiff.ok, true);
  assert.match(restoredDiff.diff, /\+# v2/);
});

await check('R1-SEC-02: server/services/session-artifacts.js 零同步 realpathSync 调用', async () => {
  const srcPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../server/services/session-artifacts.js');
  const raw = fs.readFileSync(srcPath, 'utf-8');
  const stripped = raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
  assert.equal(
    /\brealpathSync\b/.test(stripped),
    false,
    'server/services/session-artifacts.js 严禁存在同步 realpathSync 导入或调用',
  );
});

await check('R2-SEC-01: FileExplorerPanel 与 artifact-id 查表防原型属性命中（constructor/__proto__/toString）', async () => {
  for (const protoKey of ['constructor', '__proto__', 'toString', 'valueOf', 'hasOwnProperty']) {
    assert.equal(normalizeFenceLangFamily(protoKey), null, `FENCE_LANG_MAP 不得命中原型键 ${protoKey}`);
    const fences = extractPreviewFences(`\`\`\`${protoKey}\n<script>alert(1)</script>\n\`\`\``, { turnKey: 'proto' });
    assert.equal(fences.length, 0, `围栏语言 ${protoKey} 不得被识别为可预览围栏`);
  }

  const fePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../client/src/components/FileExplorerPanel.jsx');
  const feSrc = fs.readFileSync(fePath, 'utf-8');
  assert.match(
    feSrc,
    /const\s+ARTIFACT_PREVIEW_LANG\s*=\s*Object\.freeze\(\s*Object\.assign\(\s*Object\.create\(\s*null\s*\)/,
    'FileExplorerPanel ARTIFACT_PREVIEW_LANG 必须采用 null 原型冻结对象',
  );
  assert.match(
    feSrc,
    /Object\.hasOwn\(\s*ARTIFACT_PREVIEW_LANG\s*,\s*e\s*\)/,
    'FileExplorerPanel 扩展名查表必须使用 Object.hasOwn',
  );
  // 还原运行态对象字典并显式测试原型后缀名
  const m = feSrc.match(/const\s+ARTIFACT_PREVIEW_LANG\s*=\s*Object\.freeze\(\s*Object\.assign\(\s*Object\.create\(\s*null\s*\)\s*,\s*(\{[\s\S]*?\})\s*\)\s*\)/);
  assert.ok(m, '能提取 FileExplorerPanel ARTIFACT_PREVIEW_LANG 字面量');
  const langMap = new Function(`return Object.freeze(Object.assign(Object.create(null), ${m[1]}));`)();
  for (const badExt of ['constructor', '__proto__', 'toString', 'valueOf', 'svg']) {
    const resolved = Object.hasOwn(langMap, badExt) ? langMap[badExt] : null;
    assert.equal(resolved, null, `FileExplorerPanel 后缀 .${badExt} 不得命中 ARTIFACT_PREVIEW_LANG`);
  }
  assert.equal(langMap.jsx, 'jsx');
  assert.equal(langMap.html, 'html');
});

await check('R2-SEC-02 / R3-SEC-02: ArtifactsPanel 抽屉 .svg 禁用同源 blob: 改用非同源 data:image/svg+xml + DOMParser 清洗，html 走 strictDrawerSandbox', async () => {
  const baseDir = path.dirname(fileURLToPath(import.meta.url));
  const panelSrc = fs.readFileSync(path.resolve(baseDir, '../../client/src/components/ArtifactsPanel.jsx'), 'utf-8');
  const previewSrc = fs.readFileSync(path.resolve(baseDir, '../../client/src/components/ArtifactPreview.jsx'), 'utf-8');
  const sanitizeSrc = fs.readFileSync(path.resolve(baseDir, '../../client/src/utils/svgSanitize.js'), 'utf-8');

  const svgPreviewMatch = panelSrc.match(/function\s+StaticSvgPreview\b[\s\S]*?\n\}/);
  assert.ok(svgPreviewMatch, 'ArtifactsPanel 必须定义 StaticSvgPreview 组件');
  assert.match(svgPreviewMatch[0], /buildStaticSvgDataUrl/, 'StaticSvgPreview 必须调用 buildStaticSvgDataUrl');
  assert.equal(/\bcreateObjectURL\b|\bBlob\b/.test(svgPreviewMatch[0]), false, 'StaticSvgPreview 严禁使用同源 URL.createObjectURL / Blob 渲染 SVG');
  const panelNoComments = panelSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
  assert.equal(/image\/svg\+xml/.test(panelNoComments), false, 'ArtifactsPanel 代码中不得自行构造 image/svg+xml Blob');
  const sanitizeNoComments = sanitizeSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
  assert.equal(/\bcreateObjectURL\b/.test(sanitizeNoComments), false, 'svgSanitize 代码中严禁使用同源 blob: URL');
  assert.match(sanitizeSrc, /data:image\/svg\+xml;charset=utf-8,/, 'svgSanitize 必须输出非同源 data:image/svg+xml URL');
  assert.match(sanitizeSrc, /parseFromString\([^)]*'image\/svg\+xml'\)/, 'svgSanitize 必须使用 DOMParser(image/svg+xml) 清洗 DOM');
  assert.match(panelSrc, /data-testid="artifact-static-svg-preview"/, 'StaticSvgPreview 必须渲染静态 <img>');
  assert.match(
    panelSrc,
    /activeArtifact\.renderKind\s*===\s*'svg'\s*\?\s*\([\s\S]*?<StaticSvgPreview\b/,
    '抽屉 renderKind === svg 必须分支走 StaticSvgPreview 而非 PreviewIframe',
  );
  assert.match(panelSrc, /strictDrawerSandbox=\{true\}/, '抽屉交互式预览必须启用 strictDrawerSandbox={true}');
  assert.match(previewSrc, /DRAWER_STRICT_SANDBOX_FLAGS\s*=\s*'allow-scripts allow-forms'/, '抽屉 HTML 严格沙箱必须剥离 modals/popups');
  assert.match(previewSrc, /DRAWER_STRICT_CSP\s*=/, '抽屉 HTML 严格沙箱必须注入离线 CSP');

  // 直接导入纯函数校验无 DOM 环境 fail-closed 与 ensureSvgXmlns 语义
  const { ensureSvgXmlns, buildStaticSvgDataUrl } = await import('../../client/src/utils/svgSanitize.js');
  assert.match(ensureSvgXmlns('<svg width="10"><rect/></svg>'), /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.equal(buildStaticSvgDataUrl('<svg><script>x</script></svg>'), null, '无 DOMParser 时 fail-closed 不透传原始 SVG');
});

await check('R3-SEC-01: isProtectedArtifactPath 彻底零同步 FS 调用（不导入/调用 isCuaRuntimePath 及任何 *Sync）', async () => {
  const baseDir = path.dirname(fileURLToPath(import.meta.url));
  const saSrc = fs.readFileSync(path.resolve(baseDir, '../../server/services/session-artifacts.js'), 'utf-8');
  const stripped = saSrc
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
  assert.equal(/\bisCuaRuntimePath\b/.test(stripped), false, 'session-artifacts.js 不得导入或调用同步 isCuaRuntimePath');
  assert.equal(/\b(?:realpath|stat|lstat|readdir|readlink|access|exists|open|readFile)Sync\b/.test(stripped), false, 'session-artifacts.js 不得存在任何同步 FS 调用');

  // 纯内存前缀判定验证：即使文件/目录不存在于磁盘，~/.claude-gui/cu-runtime 与 RUNTIME_DIR 下路径均恒返 true
  assert.equal(isProtectedArtifactPath(path.join(HOME, '.claude-gui', 'cu-runtime', 'panel-token'), null, { home: HOME }), true);
  assert.equal(isProtectedArtifactPath(path.join(RUNTIME_DIR, 'panel-token'), null, { home: HOME }), true);
  assert.equal(isProtectedArtifactPath(path.join(RUNTIME_DIR, 'grants.json'), null, { home: HOME }), true);

  // buildRevealSpec 非 Windows 拦截 - 开头路径防选项注入
  assert.throws(() => buildRevealSpec('-R', { platform: 'darwin' }), /非法路径/);
  assert.throws(() => buildRevealSpec('--help', { platform: 'linux' }), /非法路径/);
});

await check('R3-SEC-03: 两跳悬空父目录软链（a -> b -> /outside/missing）fail-closed 隐藏并动态返 403', async () => {
  clearArtifactsCache();
  const sid = nextSid();
  const hopA = path.join(WS, 'twohop-parent');
  const hopABackup = path.join(WS, 'twohop-parent-orig');
  const hopB = path.join(WS, 'twohop-mid-link');
  const subDir = path.join(hopA, 'sub');
  const targetDoc = path.join(subDir, 'doc.md');
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(targetDoc, '# twohop v2\n');

  writeJsonl(path.join(WS_PROJ_DIR, `${sid}.jsonl`), [
    mkUser('u1', null, '写入两跳测试文档', '2026-12-23T09:00:00.000Z'),
    mkAssistant('a1', 'u1', [
      { type: 'tool_use', id: 'th1', name: 'Write', input: { file_path: targetDoc, content: '# twohop v1\n' } },
    ], '2026-12-23T09:01:00.000Z'),
    mkUser('u2', 'a1', '更新两跳测试文档', '2026-12-23T09:02:00.000Z'),
    mkAssistant('a2', 'u2', [
      { type: 'tool_use', id: 'th2', name: 'Edit', input: { file_path: targetDoc, old_string: 'v1', new_string: 'v2' } },
    ], '2026-12-23T09:03:00.000Z'),
  ]);

  const aid = fileArtifactId(targetDoc);
  const baseList = await listSessionArtifacts({ sessionId: sid, projectHash: WS_HASH, sdkRead: async () => null });
  assert.ok(baseList.artifacts.some((a) => a.id === aid && a.existsOnDisk === true), '基线状态应可见');

  // 构造两跳悬空软链：hopA -> hopB -> $OUTSIDE/nonexistent-twohop-target
  const missingOutside = path.join(OUTSIDE, 'nonexistent-twohop-target');
  assert.equal(fs.existsSync(missingOutside), false);
  fs.renameSync(hopA, hopABackup);
  fs.symlinkSync(missingOutside, hopB);
  fs.symlinkSync(hopB, hopA);

  try {
    const swList = await listSessionArtifacts({ sessionId: sid, projectHash: WS_HASH, sdkRead: async () => null });
    assert.equal(swList.artifacts.some((a) => a.id === aid), false, '两跳悬空软链后列表应 fail-closed 隐藏');

    await assert.rejects(
      () => getSessionArtifactVersion({ sessionId: sid, projectHash: WS_HASH, artifactId: aid, version: 2, sdkRead: async () => null }),
      (err) => err?.status === 403 && err?.code === 'ARTIFACT_FORBIDDEN',
      '两跳悬空软链后详情应动态返 403 ARTIFACT_FORBIDDEN',
    );
    await assert.rejects(
      () => getSessionArtifactDiff({ sessionId: sid, projectHash: WS_HASH, artifactId: aid, fromVersion: 1, toVersion: 2, sdkRead: async () => null }),
      (err) => err?.status === 403 && err?.code === 'ARTIFACT_FORBIDDEN',
      '两跳悬空软链后 diff 应动态返 403 ARTIFACT_FORBIDDEN',
    );
    const rHttp = await call('GET', `/api/sessions/${sid}/artifacts/${aid}/versions/2?projectHash=${WS_HASH}`);
    assert.equal(rHttp.status, 403);
    assert.equal(rHttp.body?.code, 'ARTIFACT_FORBIDDEN');
    assert.equal(rHttp.text.includes(TMP), false, `HTTP 403 不得泄露路径: ${rHttp.text}`);
  } finally {
    fs.rmSync(hopA, { force: true });
    fs.rmSync(hopB, { force: true });
    fs.renameSync(hopABackup, hopA);
  }

  // 恢复真实目录后立即可访问
  const restored = await listSessionArtifacts({ sessionId: sid, projectHash: WS_HASH, sdkRead: async () => null });
  assert.ok(restored.artifacts.some((a) => a.id === aid && a.existsOnDisk === true), '恢复真实目录后应重新可见');
});

await check('R4-SEC-01: 循环符号链（ELOOP）按 fail-closed 隐藏并动态返 403，恢复后复原', async () => {
  clearArtifactsCache();
  const sid = nextSid();
  const loopDir = path.join(WS, 'eloop-dir');
  const loopDirBackup = path.join(WS, 'eloop-dir-orig');
  const loopPeer = path.join(WS, 'eloop-peer');
  const docInLoop = path.join(loopDir, 'note.md');
  fs.mkdirSync(loopDir, { recursive: true });
  fs.writeFileSync(docInLoop, '# loop v2\n');

  writeJsonl(path.join(WS_PROJ_DIR, `${sid}.jsonl`), [
    mkUser('u1', null, '写入循环符号链测试文档', '2026-12-23T09:00:00.000Z'),
    mkAssistant('a1', 'u1', [
      { type: 'tool_use', id: 'el1', name: 'Write', input: { file_path: docInLoop, content: '# loop v1\n' } },
    ], '2026-12-23T09:01:00.000Z'),
    mkUser('u2', 'a1', '修改文档', '2026-12-23T09:02:00.000Z'),
    mkAssistant('a2', 'u2', [
      { type: 'tool_use', id: 'el2', name: 'Edit', input: { file_path: docInLoop, old_string: 'v1', new_string: 'v2' } },
    ], '2026-12-23T09:03:00.000Z'),
  ]);

  const aid = fileArtifactId(docInLoop);
  const baseList = await listSessionArtifacts({ sessionId: sid, projectHash: WS_HASH, sdkRead: async () => null });
  assert.ok(baseList.artifacts.some((a) => a.id === aid && a.existsOnDisk === true), '基线状态应可见');

  // 构造父目录循环软链：loopDir -> loopPeer -> loopDir（对 loopDir/note.md 执行 lstat 触发 ELOOP）
  fs.renameSync(loopDir, loopDirBackup);
  fs.symlinkSync(loopPeer, loopDir);
  fs.symlinkSync(loopDir, loopPeer);
  try {
    const swList = await listSessionArtifacts({ sessionId: sid, projectHash: WS_HASH, sdkRead: async () => null });
    assert.equal(swList.artifacts.some((a) => a.id === aid), false, '循环符号链 ELOOP 后列表应 fail-closed 隐藏');

    await assert.rejects(
      () => getSessionArtifactVersion({ sessionId: sid, projectHash: WS_HASH, artifactId: aid, version: 2, sdkRead: async () => null }),
      (err) => err?.status === 403 && err?.code === 'ARTIFACT_FORBIDDEN',
      '循环符号链 ELOOP 后详情应动态返 403 ARTIFACT_FORBIDDEN',
    );
    await assert.rejects(
      () => getSessionArtifactDiff({ sessionId: sid, projectHash: WS_HASH, artifactId: aid, fromVersion: 1, toVersion: 2, sdkRead: async () => null }),
      (err) => err?.status === 403 && err?.code === 'ARTIFACT_FORBIDDEN',
      '循环符号链 ELOOP 后 diff 应动态返 403 ARTIFACT_FORBIDDEN',
    );
    const rHttp = await call('GET', `/api/sessions/${sid}/artifacts/${aid}/versions/2?projectHash=${WS_HASH}`);
    assert.equal(rHttp.status, 403);
    assert.equal(rHttp.body?.code, 'ARTIFACT_FORBIDDEN');
    assert.equal(rHttp.text.includes(TMP), false, `HTTP 403 不得泄露路径: ${rHttp.text}`);
  } finally {
    fs.rmSync(loopDir, { force: true });
    fs.rmSync(loopPeer, { force: true });
    fs.renameSync(loopDirBackup, loopDir);
  }

  const restored = await listSessionArtifacts({ sessionId: sid, projectHash: WS_HASH, sdkRead: async () => null });
  assert.ok(restored.artifacts.some((a) => a.id === aid && a.existsOnDisk === true), '恢复原目录后应重新可见');
});

await check('R5-SEC-01: 末端互环符号链（a.md -> b.md -> a.md）在 probeDiskFileStatus 显式按 ELOOP 判 forbiddenNow 动态 403', async () => {
  clearArtifactsCache();
  const sid = nextSid();
  const fileA = path.join(WS, 'mutual-loop-a.md');
  const fileB = path.join(WS, 'mutual-loop-b.md');
  fs.writeFileSync(fileA, '# mutual v2\n');

  writeJsonl(path.join(WS_PROJ_DIR, `${sid}.jsonl`), [
    mkUser('u1', null, '写入互环测试文档', '2026-12-23T09:00:00.000Z'),
    mkAssistant('a1', 'u1', [
      { type: 'tool_use', id: 'ml1', name: 'Write', input: { file_path: fileA, content: '# mutual v1\n' } },
    ], '2026-12-23T09:01:00.000Z'),
    mkUser('u2', 'a1', '编辑互环测试文档', '2026-12-23T09:02:00.000Z'),
    mkAssistant('a2', 'u2', [
      { type: 'tool_use', id: 'ml2', name: 'Edit', input: { file_path: fileA, old_string: 'v1', new_string: 'v2' } },
    ], '2026-12-23T09:03:00.000Z'),
  ]);

  const aid = fileArtifactId(fileA);
  const baseList = await listSessionArtifacts({ sessionId: sid, projectHash: WS_HASH, sdkRead: async () => null });
  assert.ok(baseList.artifacts.some((a) => a.id === aid && a.existsOnDisk === true), '基线状态应可见');

  // 将末端文件自身替换为互环软链：fileA -> fileB -> fileA（lstat(fileA).isSymbolicLink() === true, realpathOutcome 返 ELOOP）
  fs.rmSync(fileA, { force: true });
  fs.rmSync(fileB, { force: true });
  fs.symlinkSync(fileB, fileA);
  fs.symlinkSync(fileA, fileB);
  try {
    const swList = await listSessionArtifacts({ sessionId: sid, projectHash: WS_HASH, sdkRead: async () => null });
    assert.equal(swList.artifacts.some((a) => a.id === aid), false, '末端互环软链后列表应 fail-closed 隐藏');

    await assert.rejects(
      () => getSessionArtifactVersion({ sessionId: sid, projectHash: WS_HASH, artifactId: aid, version: 2, sdkRead: async () => null }),
      (err) => err?.status === 403 && err?.code === 'ARTIFACT_FORBIDDEN',
      '末端互环软链后详情应动态返 403 ARTIFACT_FORBIDDEN',
    );
    await assert.rejects(
      () => getSessionArtifactDiff({ sessionId: sid, projectHash: WS_HASH, artifactId: aid, fromVersion: 1, toVersion: 2, sdkRead: async () => null }),
      (err) => err?.status === 403 && err?.code === 'ARTIFACT_FORBIDDEN',
      '末端互环软链后 diff 应动态返 403 ARTIFACT_FORBIDDEN',
    );
    const rHttp = await call('GET', `/api/sessions/${sid}/artifacts/${aid}/versions/2?projectHash=${WS_HASH}`);
    assert.equal(rHttp.status, 403);
    assert.equal(rHttp.body?.code, 'ARTIFACT_FORBIDDEN');
    assert.equal(rHttp.text.includes(TMP), false, `HTTP 403 不得泄露路径: ${rHttp.text}`);
  } finally {
    fs.rmSync(fileA, { force: true });
    fs.rmSync(fileB, { force: true });
    fs.writeFileSync(fileA, '# mutual v2\n');
  }

  const restored = await listSessionArtifacts({ sessionId: sid, projectHash: WS_HASH, sdkRead: async () => null });
  assert.ok(restored.artifacts.some((a) => a.id === aid && a.existsOnDisk === true), '恢复普通文件后应重新可见');
});

await check('R6-SEC-01: 中间目录软链指向受保护/越界目录且末端撞名目录时，仍按 forbiddenNow 隐藏并动态返 403', async () => {
  clearArtifactsCache();
  const sid = nextSid();
  const parentDir = path.join(WS, 'dir-collide-sub');
  const parentBackup = path.join(WS, 'dir-collide-sub-orig');
  const docFile = path.join(parentDir, 'collide.md');
  fs.mkdirSync(parentDir, { recursive: true });
  fs.writeFileSync(docFile, '# collide v2\n');

  // 在 OUTSIDE 与 ~/.ssh 下各自放置与制品同名的子目录 collide.md（非普通文件，lstat.isFile() === false）
  const outsideCollideDir = path.join(OUTSIDE, 'collide.md');
  const sshCollideDir = path.join(HOME, '.ssh', 'collide.md');
  fs.mkdirSync(outsideCollideDir, { recursive: true });
  fs.mkdirSync(sshCollideDir, { recursive: true });

  writeJsonl(path.join(WS_PROJ_DIR, `${sid}.jsonl`), [
    mkUser('u1', null, '写入撞名目录测试文档', '2026-12-23T09:00:00.000Z'),
    mkAssistant('a1', 'u1', [
      { type: 'tool_use', id: 'dc1', name: 'Write', input: { file_path: docFile, content: '# collide v1\n' } },
    ], '2026-12-23T09:01:00.000Z'),
    mkUser('u2', 'a1', '编辑文档', '2026-12-23T09:02:00.000Z'),
    mkAssistant('a2', 'u2', [
      { type: 'tool_use', id: 'dc2', name: 'Edit', input: { file_path: docFile, old_string: 'v1', new_string: 'v2' } },
    ], '2026-12-23T09:03:00.000Z'),
  ]);

  const aid = fileArtifactId(docFile);
  const baseList = await listSessionArtifacts({ sessionId: sid, projectHash: WS_HASH, sdkRead: async () => null });
  assert.ok(baseList.artifacts.some((a) => a.id === aid && a.existsOnDisk === true), '基线状态应可见');

  fs.renameSync(parentDir, parentBackup);
  try {
    for (const [label, target] of [['工作区外 OUTSIDE（末端撞名目录）', OUTSIDE], ['~/.ssh（末端撞名目录）', path.join(HOME, '.ssh')]]) {
      fs.rmSync(parentDir, { force: true });
      fs.symlinkSync(target, parentDir);

      const swList = await listSessionArtifacts({ sessionId: sid, projectHash: WS_HASH, sdkRead: async () => null });
      assert.equal(swList.artifacts.some((a) => a.id === aid), false, `${label} 后列表应隐藏该制品`);

      await assert.rejects(
        () => getSessionArtifactVersion({ sessionId: sid, projectHash: WS_HASH, artifactId: aid, version: 2, sdkRead: async () => null }),
        (err) => err?.status === 403 && err?.code === 'ARTIFACT_FORBIDDEN',
        `${label} 后详情应动态返 403 ARTIFACT_FORBIDDEN`,
      );
      await assert.rejects(
        () => getSessionArtifactDiff({ sessionId: sid, projectHash: WS_HASH, artifactId: aid, fromVersion: 1, toVersion: 2, sdkRead: async () => null }),
        (err) => err?.status === 403 && err?.code === 'ARTIFACT_FORBIDDEN',
        `${label} 后 diff 应动态返 403 ARTIFACT_FORBIDDEN`,
      );
      const rHttp = await call('GET', `/api/sessions/${sid}/artifacts/${aid}/versions/2?projectHash=${WS_HASH}`);
      assert.equal(rHttp.status, 403, `${label} HTTP 详情应返 403`);
      assert.equal(rHttp.body?.code, 'ARTIFACT_FORBIDDEN');
      assert.equal(rHttp.text.includes(TMP), false, `HTTP 403 不得泄露路径: ${rHttp.text}`);
    }
  } finally {
    fs.rmSync(parentDir, { force: true });
    fs.renameSync(parentBackup, parentDir);
    fs.rmSync(outsideCollideDir, { recursive: true, force: true });
    fs.rmSync(sshCollideDir, { recursive: true, force: true });
  }

  const restored = await listSessionArtifacts({ sessionId: sid, projectHash: WS_HASH, sdkRead: async () => null });
  assert.ok(restored.artifacts.some((a) => a.id === aid && a.existsOnDisk === true), '恢复原目录后应重新可见');
});

await check('R2-SEC-03: 悬空中间父目录符号链动态 403 与局域网默认导出 ~/Downloads 软链逃逸 403', async () => {
  // Part A: 悬空中间父目录符号链（如 linkToSsh/missing/sub.md）动态隐藏 + 403，恢复后复原
  clearArtifactsCache();
  const sid = nextSid();
  const subParent = path.join(WS, 'dangling-parent');
  const subParentBackup = path.join(WS, 'dangling-parent-orig');
  const nestedDir = path.join(subParent, 'missing');
  const nestedFile = path.join(nestedDir, 'sub.md');
  fs.mkdirSync(nestedDir, { recursive: true });
  fs.writeFileSync(nestedFile, '# v2\n');

  writeJsonl(path.join(WS_PROJ_DIR, `${sid}.jsonl`), [
    mkUser('u1', null, '写入悬空测试文件', '2026-12-23T09:00:00.000Z'),
    mkAssistant('a1', 'u1', [
      { type: 'tool_use', id: 'dp1', name: 'Write', input: { file_path: nestedFile, content: '# v1\n' } },
    ], '2026-12-23T09:01:00.000Z'),
    mkUser('u2', 'a1', '编辑悬空测试文件', '2026-12-23T09:02:00.000Z'),
    mkAssistant('a2', 'u2', [
      { type: 'tool_use', id: 'dp2', name: 'Edit', input: { file_path: nestedFile, old_string: '# v1', new_string: '# v2' } },
    ], '2026-12-23T09:03:00.000Z'),
  ]);

  const aid = fileArtifactId(nestedFile);
  const baseList = await listSessionArtifacts({ sessionId: sid, projectHash: WS_HASH, sdkRead: async () => null });
  assert.ok(baseList.artifacts.some((a) => a.id === aid), '基线状态 nestedFile 应可见');

  const danglingTargets = [
    { label: '悬空指向 ~/.ssh/nonexistent-dir', target: path.join(HOME, '.ssh', 'nonexistent-dir') },
    { label: '悬空指向工作区外 OUTSIDE/nonexistent-dir', target: path.join(OUTSIDE, 'nonexistent-dir') },
  ];

  fs.renameSync(subParent, subParentBackup);
  try {
    for (const { label, target } of danglingTargets) {
      assert.equal(fs.existsSync(target), false, `前置断言：${target} 应不存在以构造悬空符号链`);
      fs.rmSync(subParent, { force: true });
      fs.symlinkSync(target, subParent);

      const swList = await listSessionArtifacts({ sessionId: sid, projectHash: WS_HASH, sdkRead: async () => null });
      assert.equal(swList.artifacts.some((a) => a.id === aid), false, `${label} 后列表应隐藏该制品`);

      await assert.rejects(
        () => getSessionArtifactVersion({ sessionId: sid, projectHash: WS_HASH, artifactId: aid, version: 2, sdkRead: async () => null }),
        (err) => err?.status === 403 && err?.code === 'ARTIFACT_FORBIDDEN',
        `${label} 后详情应返 403 ARTIFACT_FORBIDDEN`,
      );
      await assert.rejects(
        () => getSessionArtifactDiff({ sessionId: sid, projectHash: WS_HASH, artifactId: aid, fromVersion: 1, toVersion: 2, sdkRead: async () => null }),
        (err) => err?.status === 403 && err?.code === 'ARTIFACT_FORBIDDEN',
        `${label} 后 diff 应返 403 ARTIFACT_FORBIDDEN`,
      );
      const rHttp = await call('GET', `/api/sessions/${sid}/artifacts/${aid}/versions/2?projectHash=${WS_HASH}`);
      assert.equal(rHttp.status, 403, `${label} HTTP 详情应返 403`);
      assert.equal(rHttp.body?.code, 'ARTIFACT_FORBIDDEN');
      assert.equal(rHttp.text.includes(TMP), false, `HTTP 403 不得泄露路径: ${rHttp.text}`);
    }
  } finally {
    fs.rmSync(subParent, { force: true });
    fs.renameSync(subParentBackup, subParent);
  }

  const restored = await listSessionArtifacts({ sessionId: sid, projectHash: WS_HASH, sdkRead: async () => null });
  assert.ok(restored.artifacts.some((a) => a.id === aid && a.existsOnDisk === true), '恢复原目录后应重新可见');

  // Part B: 局域网默认导出（不传 targetPath）且 ~/Downloads 为指向 $HOME 外目录的软链 → 403
  const downloadsPath = path.join(HOME, 'Downloads');
  const escapedDlTarget = path.join(OUTSIDE, 'lan-escaped-downloads');
  fs.mkdirSync(escapedDlTarget, { recursive: true });
  fs.rmSync(downloadsPath, { recursive: true, force: true });
  fs.symlinkSync(escapedDlTarget, downloadsPath);
  try {
    const rLanDef = await call(
      'POST',
      '/api/artifacts/export',
      { content: '# escaped', fileName: 'report.md' },
      { host: '192.168.1.9:6677' },
    );
    assert.equal(rLanDef.status, 403, `局域网默认 ~/Downloads 软链逃出 $HOME 应返 403，实际 ${rLanDef.status} ${rLanDef.text}`);
    assert.equal(rLanDef.body?.code, 'ARTIFACT_EXPORT_FORBIDDEN');
    assert.equal(rLanDef.text.includes(TMP), false, `403 不得泄露路径: ${rLanDef.text}`);
    assert.equal(fs.existsSync(path.join(escapedDlTarget, 'report.md')), false, '逃逸目录中绝不得写入导出文件');
  } finally {
    fs.rmSync(downloadsPath, { recursive: true, force: true });
    fs.mkdirSync(downloadsPath, { recursive: true });
  }
});

await new Promise((r) => server.close(r));
fs.rmSync(TMP, { recursive: true, force: true });

const failed = results.filter((x) => !x).length;
console.log(`\ncheck-r303-session-artifacts: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
