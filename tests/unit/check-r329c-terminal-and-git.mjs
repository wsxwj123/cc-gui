#!/usr/bin/env node
// r329c 白盒单测：
// 1) 前端终端上下文工具（ANSI 7-bit/8-bit C1 剥离、多类凭据脱敏与线性性能、折行提取上限、选区优先截断、自适应围栏、草稿/空槽/锁定注入路由）；
// 2) 后端路径安全（expandProjectInputPath Windows/POSIX/UNC/.. 段/控制符）、probe-dir（local-only 隔离、敏感目录拒访、悬空软链、父仓子目录、报错脱敏）
//    与 PUT /api/settings _initGit（禁根目录/家目录/敏感目录、信任门禁、launch-gate 专用出口、失败清理半残 .git、无宿主机路径泄露）。
// Run: node tests/unit/check-r329c-terminal-and-git.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

// ── 隔离测试 HOME（在导入任何服务端路由模块之前生效，绝不触碰真实 ~/.claude） ──
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r329c-unit-')));
const ISO_HOME = path.join(TMP, 'home');
for (const d of [
  path.join(ISO_HOME, '.claude', 'projects'),
  path.join(ISO_HOME, '.claude-gui'),
  path.join(ISO_HOME, '.ssh'),
  path.join(ISO_HOME, '.aws'),
  path.join(ISO_HOME, '.gnupg'),
]) {
  fs.mkdirSync(d, { recursive: true });
}
fs.writeFileSync(path.join(ISO_HOME, '.claude', 'settings.json'), JSON.stringify({ model: 'claude-opus-4-6' }) + '\n');
fs.writeFileSync(path.join(ISO_HOME, '.claude.json'), JSON.stringify({ projects: {} }, null, 2) + '\n');

process.env.HOME = ISO_HOME;
process.env.USERPROFILE = ISO_HOME;
process.env.CLAUDE_CONFIG_DIR = path.join(ISO_HOME, '.claude');
process.env.CGUI_DISABLE_FILE_WATCHER = '1';
process.env.GIT_CEILING_DIRECTORIES = TMP;
for (const k of Object.keys(process.env)) {
  if (/^ANTHROPIC_/.test(k) || /^(https?|all)_proxy$/i.test(k)) delete process.env[k];
}
if (os.homedir() !== ISO_HOME) {
  console.error('check-r329c-terminal-and-git: 家目录隔离未生效');
  process.exit(2);
}

const {
  stripTerminalAnsi,
  redactTerminalSecrets,
  extractTerminalLines,
  extractTerminalContext,
  formatTerminalContextForPrompt,
  resolveTerminalComposerTarget,
  TERMINAL_TRUNCATE_NOTICE,
} = await import('../../client/src/utils/terminalContext.js');
const { HOME_DRAFT_KEY } = await import('../../client/src/utils/steerQueue.js');
const {
  isAbsoluteLocalOnlyEndpoint,
  evaluateManagedTunnelPolicy,
} = await import('../../server/services/local-only-gate.js');
const { gitInitNewEmptyDir } = await import('../../server/services/launch-gate.js');
const {
  default: settingsRoutes,
  expandProjectInputPath,
  isForbiddenGitInitDir,
} = await import('../../server/routes/settings.js');
const { default: express } = await import('express');

let passed = 0;
let failed = 0;
const runTest = async (name, fn) => {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}\n      ${String(err?.message || err).split('\n').join('\n      ')}`);
  }
};

console.log('r329c 终端上下文、脱敏、路由与后端目录/Git 安全白盒测试');

// ── 1. 前端终端工具测试 ───────────────────────────────────────────────────────
await runTest('stripTerminalAnsi: 剥离 7-bit 与 8-bit C1（CSI/OSC/DCS/SOS/PM/APC + 0x9c ST），保留 \\n/\\t', () => {
  const raw = [
    '\x1b]0;my-terminal-title\x07',
    '\x1b]2;title-with-c1-st\x9c',
    '\x1b[1;32mPASS\x1b[0m\tunit test\r\n',
    '\x1b(B\x1b[2Kprogress\r100%\x00\x07\x08\x7f\n',
    '\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\\n',
    '\x90dcs-payload\x9c\x98sos-payload\x9c\x9epm-payload\x9c\x9fapc-payload\x9cvisible-tail',
  ].join('');
  assert.equal(stripTerminalAnsi(raw), 'PASS\tunit test\nprogress\n100%\nlink\nvisible-tail');
});

await runTest('stripTerminalAnsi: 未闭合畸形序列与超长输入线性耗时', () => {
  const malformed = '\x1b]0;unterminated-osc\n\x90unterminated-dcs\nkeep-next-line\n' + '\x1b[1;2;'.repeat(20_000) + '\nok';
  const t0 = performance.now();
  const out = stripTerminalAnsi(malformed);
  const elapsed = performance.now() - t0;
  assert.ok(out.includes('keep-next-line'), '未闭合 OSC/DCS 不得吞掉下一行');
  assert.ok(out.endsWith('\nok'), '未闭合 CSI 遇换行应安全停止');
  assert.ok(elapsed < 200, `耗时过长: ${elapsed.toFixed(1)}ms`);
});

await runTest('redactTerminalSecrets: 全量覆盖新旧凭据、授权头与长 JWT URL 凭据且不误伤普通字段', () => {
  const longJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.' + 'A'.repeat(600) + '.' + 'B'.repeat(200);
  const sample = [
    'anthropic=sk-ant-api03-secretvalue1234567890',
    'openai=sk-proj1234567890abcdef1234',
    'gh1=ghp_1234567890abcdef1234567890',
    'gh2=ghs_abcdef1234567890abcdef',
    'ghpat=github_pat_11ABCDEFG_0123456789abcdefABCDEF',
    'google=AIzaSyA1234567890abcdefghijk',
    'aws=AKIAIOSFODNN7EXAMPLE',
    'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
    'Authorization: Basic dXNlcjpwYXNzMTIz',
    'Proxy-Authorization: Basic YWRtaW46c2VjcmV0',
    'export ANTHROPIC_API_KEY="my-ant-key"',
    "OPENAI_API_KEY='my-oai-key'",
    'GEMINI_API_KEY=gem_plain_secret',
    'DEEPSEEK_API_KEY=ds_plain_secret',
    'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    'PASSWORD=hunter2',
    'GITHUB_TOKEN=gh_plain_tok_val',
    'GH_TOKEN=gh_cli_tok_val',
    'NPM_TOKEN=npm_secret_val',
    'CLIENT_SECRET=oauth_client_secret_val',
    'JWT_SECRET=jwt_signing_key_val',
    'API_KEY=standalone_api_key',
    'TOKEN=standalone_token_val',
    'SECRET=standalone_secret_val',
    `git clone https://alice:${longJwt}@github.com/org/repo.git`,
    'Basic usage guide for developers',
    'safe_url=https://example.com:8080/api?email=dev@example.com',
    'NODE_ENV=production MAX_TOKENS=4096',
  ].join('\n');

  const out = redactTerminalSecrets(sample);
  for (const leaked of [
    'sk-ant-api03-secretvalue1234567890',
    'sk-proj1234567890abcdef1234',
    'ghp_1234567890abcdef1234567890',
    'ghs_abcdef1234567890abcdef',
    'github_pat_11ABCDEFG_0123456789abcdefABCDEF',
    'AIzaSyA1234567890abcdefghijk',
    'AKIAIOSFODNN7EXAMPLE',
    'eyJhbGciOiJIUzI1NiJ9.payload.sig',
    'dXNlcjpwYXNzMTIz',
    'YWRtaW46c2VjcmV0',
    'my-ant-key',
    'my-oai-key',
    'gem_plain_secret',
    'ds_plain_secret',
    'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    'hunter2',
    'gh_plain_tok_val',
    'gh_cli_tok_val',
    'npm_secret_val',
    'oauth_client_secret_val',
    'jwt_signing_key_val',
    'standalone_api_key',
    'standalone_token_val',
    'standalone_secret_val',
    longJwt,
  ]) {
    assert.equal(out.includes(leaked), false, `凭据未脱敏: ${leaked.slice(0, 40)}`);
  }
  assert.ok(out.includes('Authorization: Bearer [REDACTED]'));
  assert.ok(out.includes('Authorization: Basic [REDACTED]'));
  assert.ok(out.includes('Proxy-Authorization: Basic [REDACTED]'));
  assert.ok(out.includes('GITHUB_TOKEN=[REDACTED]'));
  assert.ok(out.includes('CLIENT_SECRET=[REDACTED]'));
  assert.ok(out.includes('API_KEY=[REDACTED]'));
  assert.ok(out.includes('TOKEN=[REDACTED]'));
  assert.ok(out.includes('SECRET=[REDACTED]'));
  assert.ok(out.includes('https://[REDACTED]@github.com/org/repo.git'));
  // 不误伤普通英文、普通端口 URL 与非敏感变量
  assert.ok(out.includes('Basic usage guide for developers'));
  assert.ok(out.includes('safe_url=https://example.com:8080/api?email=dev@example.com'));
  assert.ok(out.includes('NODE_ENV=production MAX_TOKENS=4096'));
});

await runTest('redactTerminalSecrets: 超长病态输入保持线性性能无 ReDoS', () => {
  const payload = [
    'https://' + 'a'.repeat(50_000) + ':' + 'b'.repeat(50_000),
    'Bearer ' + 'x'.repeat(50_000),
    'Authorization: Basic ' + 'y'.repeat(50_000),
    'A'.repeat(50_000) + '_API_KEY=value',
  ].join('\n');
  const t0 = performance.now();
  const out = redactTerminalSecrets(payload);
  const elapsed = performance.now() - t0;
  assert.ok(out.includes('Bearer [REDACTED]'));
  assert.ok(out.includes('Authorization: Basic [REDACTED]'));
  assert.ok(elapsed < 300, `脱敏耗时异常（疑似回溯）: ${elapsed.toFixed(1)}ms`);
});

await runTest('extractTerminalLines: 拼接 isWrapped 折行、执行单行字符上限与去首尾空行', () => {
  const rawRows = [
    { text: '   ', isWrapped: false },
    { text: 'first line', isWrapped: false },
    { text: 'long wrapped ', isWrapped: false },
    { text: 'continuation part   ', isWrapped: true },
    { text: '', isWrapped: false },
    { text: 'last non-empty   ', isWrapped: false },
    { text: '   ', isWrapped: false },
  ];
  const fakeBuffer = {
    length: rawRows.length,
    getLine(idx) {
      const row = rawRows[idx];
      if (!row) return undefined;
      return {
        isWrapped: row.isWrapped,
        translateToString(trimRight) {
          return trimRight ? row.text.replace(/[ \t]+$/, '') : row.text;
        },
      };
    },
  };
  assert.deepEqual(extractTerminalLines(fakeBuffer, { maxLines: 10 }), [
    'first line',
    'long wrapped continuation part',
    '',
    'last non-empty',
  ]);
  // 验证超长单逻辑行受 maxLineChars 保护且保留尾部
  const hugeRows = Array.from({ length: 100 }, (_, i) => ({
    text: i === 99 ? 'TAIL_END_MARKER' : 'x'.repeat(100),
    isWrapped: i > 0,
  }));
  const hugeBuf = {
    length: hugeRows.length,
    getLine(idx) {
      const r = hugeRows[idx];
      return { isWrapped: r.isWrapped, translateToString: () => r.text };
    },
  };
  const capped = extractTerminalLines(hugeBuf, { maxLines: 5, maxLineChars: 200 });
  assert.equal(capped.length, 1);
  assert.ok(capped[0].length <= 200);
  assert.ok(capped[0].endsWith('TAIL_END_MARKER'));
});

await runTest('extractTerminalContext & formatTerminalContextForPrompt: 选区优先、截断、自适应围栏与头部 ANSI 清洗', () => {
  const selRes = extractTerminalContext({
    selection: '\x1b[31mselected error sk-ant-api03-abcdef1234567890\x1b[0m',
    lines: ['recent line 1'],
  });
  assert.equal(selRes.source, 'selection');
  assert.equal(selRes.content, 'selected error [REDACTED]');

  const lines = Array.from({ length: 40 }, (_, i) => `row-${String(i).padStart(2, '0')}-payload-abcdef`);
  const trunc = extractTerminalContext({ lines, maxLines: 40, maxChars: 120 });
  assert.equal(trunc.truncated, true);
  assert.ok(trunc.content.startsWith(`${TERMINAL_TRUNCATE_NOTICE}\n`));
  assert.ok(trunc.content.length <= 120);
  assert.ok(trunc.content.endsWith('row-39-payload-abcdef'));

  const withBackticks = 'echo "hi"\n```js\n1\n```';
  const formatted = formatTerminalContextForPrompt({
    content: withBackticks,
    source: 'selection',
    tabLabel: '\x1b[31mSSH · prod\x1b[0m\x07\nmalicious',
    cwd: '/srv/\x1b[32mapp\x1b[0m\r\nline2',
  });
  assert.ok(formatted.startsWith('[终端选中输出] SSH · prod malicious (/srv/app line2)\n````text\n'));
  assert.ok(formatted.endsWith('\n````'));
});

await runTest('resolveTerminalComposerTarget: 支持草稿会话、分屏空槽路由 HOME_DRAFT_KEY 不错填及锁定项目隔离', () => {
  const sessA = { sessionId: 'sid-a', projectHash: 'h-a', projectPath: '/proj/a' };
  const draftA = { draftId: 'd1-1', projectHash: 'h-a', projectPath: '/proj/a' };
  const sessB = { sessionId: 'sid-b', projectHash: 'h-b', projectPath: '/proj/b' };

  // 未锁定 + 草稿会话聚焦 -> 正确路由到 draft 键
  const rDraft = resolveTerminalComposerTarget({
    isLocked: false,
    paneSessions: [draftA],
    paneCount: 1,
    activeTabIndex: 0,
    selectedSession: null,
  });
  assert.equal(rDraft.matched, true);
  assert.equal(rDraft.targetKey, 'draft-h-a-d1-1');

  // 未锁定 + 2 屏分屏聚焦第 2 个空槽 -> 定向 HOME_DRAFT_KEY，绝不静默回落写入非聚焦的 sessA
  const rEmptySlot = resolveTerminalComposerTarget({
    isLocked: false,
    paneSessions: [sessA, null],
    paneCount: 2,
    activeTabIndex: 1,
    selectedSession: sessA,
  });
  assert.equal(rEmptySlot.matched, true);
  assert.equal(rEmptySlot.targetKey, HOME_DRAFT_KEY);

  // 锁定项目 A，主区仅打开项目 B -> 拒填
  const rLockedMiss = resolveTerminalComposerTarget({
    isLocked: true,
    lockedProjectHash: 'h-a',
    lockedProjectPath: '/proj/a',
    effectiveSession: sessA,
    paneSessions: [sessB],
    paneCount: 1,
    activeTabIndex: 0,
    selectedSession: sessB,
  });
  assert.equal(rLockedMiss.matched, false);
  assert.equal(rLockedMiss.targetKey, null);

  // 锁定项目 A，主区打开项目 A 草稿 -> 允许
  const rLockedDraft = resolveTerminalComposerTarget({
    isLocked: true,
    lockedProjectHash: 'h-a',
    lockedProjectPath: '/proj/a',
    paneSessions: [sessB, draftA],
    paneCount: 2,
    activeTabIndex: 0,
    selectedSession: sessB,
  });
  assert.equal(rLockedDraft.matched, true);
  assert.equal(rLockedDraft.targetKey, 'draft-h-a-d1-1');
});

// ── 2. 后端路径安全与权限门禁白盒测试 ────────────────────────────────────────
await runTest('expandProjectInputPath: 校验 Windows 盘根、无盘符拒、UNC/设备路径拒、.. 段与控制符拒', () => {
  // Windows 盘根不得退化为相对 'C:'
  assert.deepEqual(expandProjectInputPath('C:\\\\', { home: 'C:\\Users\\dev', platform: 'win32' }), { ok: true, clean: 'C:\\' });
  assert.deepEqual(expandProjectInputPath('C://', { home: 'C:\\Users\\dev', platform: 'win32' }), { ok: true, clean: 'C:\\' });
  assert.deepEqual(expandProjectInputPath('D:\\work\\proj\\', { home: 'C:\\Users\\dev', platform: 'win32' }), { ok: true, clean: 'D:\\work\\proj' });
  assert.deepEqual(expandProjectInputPath('~/proj', { home: 'C:\\Users\\dev', platform: 'win32' }), { ok: true, clean: 'C:\\Users\\dev\\proj' });

  // Windows 拒绝无盘符 /foo、盘相对 C:foo、UNC 与设备路径
  for (const badWin of ['/foo', '\\foo', 'C:foo', '\\\\host\\share', '//host/share', '\\\\?\\C:\\foo', '\\\\.\\pipe\\x', 'C:\\a\\..\\b', 'C:\\a\0b', 'C:\\a\nb']) {
    const r = expandProjectInputPath(badWin, { home: 'C:\\Users\\dev', platform: 'win32' });
    assert.equal(r.ok, false, `win32 应拒绝: ${JSON.stringify(badWin)}`);
  }

  // POSIX 正常与拒绝用例
  assert.deepEqual(expandProjectInputPath('/', { home: '/Users/dev', platform: 'darwin' }), { ok: true, clean: '/' });
  assert.deepEqual(expandProjectInputPath('/tmp/demo///', { home: '/Users/dev', platform: 'darwin' }), { ok: true, clean: '/tmp/demo' });
  for (const badPosix of ['', '   ', 'rel/dir', '/a/../b', '~/../etc', '/a\0b', '/a\x1fb', '\\\\?\\foo']) {
    const r = expandProjectInputPath(badPosix, { home: '/Users/dev', platform: 'darwin' });
    assert.equal(r.ok, false, `posix 应拒绝: ${JSON.stringify(badPosix)}`);
  }
});

await runTest('isForbiddenGitInitDir: 硬拒绝文件系统根目录与用户家目录（POSIX 与 Windows）', () => {
  assert.equal(isForbiddenGitInitDir('/', { home: '/Users/dev', platform: 'darwin' }), true);
  assert.equal(isForbiddenGitInitDir('/Users/dev', { home: '/Users/dev', platform: 'darwin' }), true);
  assert.equal(isForbiddenGitInitDir('/Users/dev/', { home: '/Users/dev', platform: 'darwin' }), true);
  assert.equal(isForbiddenGitInitDir('/Users/dev/my-app', { home: '/Users/dev', platform: 'darwin' }), false);
  assert.equal(isForbiddenGitInitDir('C:\\', { home: 'C:\\Users\\dev', platform: 'win32' }), true);
  assert.equal(isForbiddenGitInitDir('c:\\users\\dev', { home: 'C:\\Users\\dev', platform: 'win32' }), true);
  assert.equal(isForbiddenGitInitDir('C:\\Users\\dev\\proj', { home: 'C:\\Users\\dev', platform: 'win32' }), false);
});

await runTest('local-only-gate: /api/projects/probe-dir 归入绝对 LOCAL_ONLY 并禁止公网 standard / readonly-approve 访问', () => {
  assert.equal(isAbsoluteLocalOnlyEndpoint('GET', '/api/projects/probe-dir'), true);
  assert.equal(evaluateManagedTunnelPolicy('readonly-approve', 'GET', '/api/projects/probe-dir').allowed, false);
  assert.equal(evaluateManagedTunnelPolicy('standard', 'GET', '/api/projects/probe-dir').allowed, false);
  // 既有 /api/projects 列表在 readonly-approve 仍正常放行
  assert.equal(evaluateManagedTunnelPolicy('readonly-approve', 'GET', '/api/projects').allowed, true);
});

// ── 3. 启动隔离 Express 实例实测 /api/projects/probe-dir 与 PUT /api/settings _initGit ──
const app = express();
app.use(express.json());
app.use('/api', settingsRoutes);
const server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
const port = server.address().port;

const callApi = (method, urlPath, { body, headers = {} } = {}) => new Promise((resolve, reject) => {
  const payload = body === undefined ? '' : JSON.stringify(body);
  const reqHeaders = {
    ...(body !== undefined ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
    ...headers,
  };
  const req = http.request({ host: '127.0.0.1', port, path: `/api${urlPath}`, method, headers: reqHeaders }, (res) => {
    let raw = '';
    res.on('data', (c) => { raw += c; });
    res.on('end', () => {
      let json = null;
      try { json = JSON.parse(raw); } catch {}
      resolve({ status: res.statusCode, json, raw });
    });
  });
  req.on('error', reject);
  if (payload) req.end(payload);
  else req.end();
});

try {
  await runTest('probe-dir: 拒绝隧道/非本机头（403）与四大敏感目录子树（403），且响应不含宿主机路径', async () => {
    const validTarget = path.join(TMP, 'probe-nonexist');
    const rTunnel = await callApi('GET', `/projects/probe-dir?path=${encodeURIComponent(validTarget)}`, {
      headers: { 'cf-connecting-ip': '203.0.113.10' },
    });
    assert.equal(rTunnel.status, 403);
    assert.equal(rTunnel.json?.code, 'LOCAL_ONLY');
    assert.equal(rTunnel.raw.includes(TMP), false, '报错不得包含宿主机路径');

    for (const sens of ['.ssh', '.aws', '.gnupg', '.claude-gui']) {
      const p = path.join(ISO_HOME, sens);
      const rSens = await callApi('GET', `/projects/probe-dir?path=${encodeURIComponent(p)}`);
      assert.equal(rSens.status, 403, `敏感目录应被拒绝: ${sens}`);
      assert.equal(rSens.json?.code, 'SENSITIVE_DIR_FORBIDDEN');
      assert.equal(rSens.raw.includes(TMP), false, '敏感目录报错不得包含宿主机路径');
    }
  });

  await runTest('probe-dir: 悬空软链返 400（不误判 exists:false）；父级 Git 仓库内不存在子目录返 isGitRepo:true, defaultInitGit:false', async () => {
    const danglingLink = path.join(TMP, 'dangling-symlink');
    fs.symlinkSync(path.join(TMP, 'never-exists-target'), danglingLink);
    const rLink = await callApi('GET', `/projects/probe-dir?path=${encodeURIComponent(danglingLink)}`);
    assert.equal(rLink.status, 400);
    assert.match(rLink.json?.error || '', /符号链接/);
    assert.equal(rLink.raw.includes(TMP), false, '悬空软链错误不得包含宿主机路径');

    const parentRepo = path.join(TMP, 'parent-git-repo');
    fs.mkdirSync(parentRepo, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: parentRepo });
    const futureSubdir = path.join(parentRepo, 'nested', 'new-subdir');
    const rSub = await callApi('GET', `/projects/probe-dir?path=${encodeURIComponent(futureSubdir)}`);
    assert.equal(rSub.status, 200);
    assert.equal(rSub.json?.exists, false);
    assert.equal(rSub.json?.isGitRepo, true);
    assert.equal(rSub.json?.defaultInitGit, false);

    // 非目录文件返 400 且脱敏
    const regularFile = path.join(TMP, 'plain-file.txt');
    fs.writeFileSync(regularFile, 'hi\n');
    const rFile = await callApi('GET', `/projects/probe-dir?path=${encodeURIComponent(regularFile)}`);
    assert.equal(rFile.status, 400);
    assert.equal(rFile.json?.error, '路径不是目录');
    assert.equal(rFile.raw.includes(TMP), false);
  });

  await runTest('PUT /api/settings _initGit: 硬拒绝家目录与敏感目录；未信任已有目录跳过初始化；新建空目录走 gitInitNewEmptyDir 成功', async () => {
    // 1) 用户家目录传 _initGit: true 绝不生成 .git，且报错脱敏无路径
    const rHome = await callApi('PUT', '/settings', {
      body: { _addProject: ISO_HOME, _initGit: true },
    });
    assert.equal(rHome.status, 200);
    assert.equal(fs.existsSync(path.join(ISO_HOME, '.git')), false, '家目录绝不可初始化 .git');
    assert.ok(rHome.json?.gitInitError);
    assert.equal(rHome.json.gitInitError.includes(TMP), false, 'gitInitError 不得包含宿主机路径');

    // 2) 敏感目录 ~/.ssh 传 _initGit: true 绝不生成 .git
    const sshDir = path.join(ISO_HOME, '.ssh');
    const rSsh = await callApi('PUT', '/settings', {
      body: { _addProject: sshDir, _initGit: true },
    });
    assert.equal(rSsh.status, 200);
    assert.equal(fs.existsSync(path.join(sshDir, '.git')), false, '敏感目录绝不可初始化 .git');
    assert.ok(rSsh.json?.gitInitError);

    // 3) 未信任的已有空目录传 _initGit: true，经 workspaceTrustGate 拦截跳过初始化且不污染目录
    const untrustedEmpty = path.join(TMP, 'untrusted-existing-empty');
    fs.mkdirSync(untrustedEmpty, { recursive: true });
    const rUntrusted = await callApi('PUT', '/settings', {
      body: { _addProject: untrustedEmpty, _initGit: true },
    });
    assert.equal(rUntrusted.status, 200);
    assert.equal(fs.existsSync(path.join(untrustedEmpty, '.git')), false, '未信任已有目录绝不绕过门禁 git init');
    assert.match(rUntrusted.json?.gitInitError || '', /尚未信任/);

    // 4) 本次 _createDir: true 新建空目录经 gitInitNewEmptyDir 成功初始化 .git
    const brandNewDir = path.join(TMP, 'brand-new-auto-git');
    const rNew = await callApi('PUT', '/settings', {
      body: { _addProject: brandNewDir, _createDir: true, _initGit: true },
    });
    assert.equal(rNew.status, 200);
    assert.equal(rNew.json?.gitInitialized, true);
    assert.equal(rNew.json?.gitState, 'repoNoCommit');
    assert.equal(fs.existsSync(path.join(brandNewDir, '.git')), true);
  });

  await runTest('gitInitNewEmptyDir: 拒绝非空目录与符号链接', async () => {
    const nonEmpty = path.join(TMP, 'nonempty-for-gate');
    fs.mkdirSync(nonEmpty, { recursive: true });
    fs.writeFileSync(path.join(nonEmpty, 'a.txt'), '1');
    await assert.rejects(() => gitInitNewEmptyDir(nonEmpty), { code: 'ENOTEMPTY' });

    const realEmpty = path.join(TMP, 'real-empty-for-sym');
    fs.mkdirSync(realEmpty, { recursive: true });
    const symDir = path.join(TMP, 'sym-to-empty');
    fs.symlinkSync(realEmpty, symDir);
    await assert.rejects(() => gitInitNewEmptyDir(symDir), { code: 'ENOTDIR' });
    assert.equal(fs.existsSync(path.join(realEmpty, '.git')), false);
  });

  if (process.platform !== 'win32') {
    await runTest('PUT /api/settings _initGit 失败清理: 自动删除本次半残 .git 且 gitInitError 不泄露宿主机路径与 stderr', async () => {
      const fakeBin = path.join(TMP, 'fake-git-bin');
      fs.mkdirSync(fakeBin, { recursive: true });
      const fakeGit = path.join(fakeBin, 'git');
      fs.writeFileSync(
        fakeGit,
        [
          '#!/bin/sh',
          'if [ "$1" = "-C" ]; then DIR="$2"; shift 2; else DIR="."; fi',
          'if [ "$1" = "init" ]; then',
          '  mkdir -p "$DIR/.git"',
          '  echo "fatal: simulated init error SECRETPATH $DIR" >&2',
          '  exit 1',
          'fi',
          'echo "fatal: not a git repository" >&2',
          'exit 128',
        ].join('\n') + '\n',
        { mode: 0o755 },
      );
      const oldPath = process.env.PATH;
      process.env.PATH = `${fakeBin}${path.delimiter}${oldPath || '/usr/bin:/bin'}`;
      try {
        const failDir = path.join(TMP, 'brand-new-init-fail');
        const rFail = await callApi('PUT', '/settings', {
          body: { _addProject: failDir, _createDir: true, _initGit: true },
        });
        assert.equal(rFail.status, 200, 'git init 失败不应阻断工作区添加');
        assert.equal(fs.existsSync(path.join(failDir, '.git')), false, '失败后应清理本次新建的半残 .git');
        assert.ok(rFail.json?.gitInitError, '应返回脱敏 gitInitError');
        assert.equal(rFail.json.gitInitError.includes('SECRETPATH'), false, 'gitInitError 不得泄露 stderr 原文');
        assert.equal(rFail.json.gitInitError.includes(TMP), false, 'gitInitError 不得泄露宿主机路径');
      } finally {
        process.env.PATH = oldPath;
      }
    });
  }
} finally {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(() => resolve()));
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(failed ? `\n${passed} 通过，${failed} 失败` : `\n全部通过（${passed}/${passed}）`);
process.exit(failed ? 1 : 0);
