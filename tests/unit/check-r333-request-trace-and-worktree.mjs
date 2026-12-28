#!/usr/bin/env node
// r333 白盒单元测试：覆盖请求诊断环脱敏/ReDoS/16KiB裁剪回落/双出口不误伤枚举/真值表，
// 以及 Git Worktree 名称校验/路径规范化/子目录边界/PowerShell转义/UNSAFE_BRANCH_NAME/会话元数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import http from 'node:http';
import { performance } from 'node:perf_hooks';

import {
  createRequestTraceStore,
  requestTraceStore,
  sanitizeSensitiveText,
  sanitizeErrorSummary,
  sanitizeUrlField,
  extractRequestSkeleton,
  normalizeTraceUsage,
  enforceEntryByteLimit,
  sanitizeRecordForOutput,
} from '../../server/utils/request-trace.js';

import {
  isValidWorktreeName,
  generateWorktreeName,
  canonicalizePathWithMissingTail,
  isSameOrSubWorktreePath,
  resolveWorktreeTrustPrecheck,
  quoteShellArg,
  buildMergeGuidance,
  isPathBusyError,
} from '../../server/services/worktree-ops.js';

import {
  recordTrustedManagedWorktree,
  isTrustedSync,
} from '../../server/services/workspace-trust.js';
import { allowManagedSiblingOutsideHome } from '../../server/routes/worktree.js';
import { warmupTraceSecrets } from '../../server/routes/settings.js';
import { deriveSessionWorktreeMeta } from '../../server/services/session-reader.js';

test('r333-A1 固定 4 步净化：换行粘连 Authorization、RFC 6265 双引号 Cookie、AWS4、全套敏感键值与嵌套转义 JSON', () => {
  const raw = [
    'foo\nAuthorization: Token SUPER_SECRET_TOKEN_111',
    'Set-Cookie: sid="supersecret123"; Path=/; HttpOnly',
    'Cookie: a=COOKIE_A_222; b=COOKIE_B_333',
    'Authorization: AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261228/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=deadbeef1234567890abcdef',
    'Proxy-Authorization: Basic dXNlcjpwYXNzU0VDUkVUUjMzMw==',
    'api_secret=API_SEC_444 refresh_token=REF_TOK_555 x-auth-token: XAUTH_666 signature=SIG_777',
    '{\\"signature\\":\\"abc\\\\\\"secret_tail\\", \\"api_key\\":\\"NESTED_KEY_888\\"}',
    '\u001b[31mANSI\u001b[0m \u202eBIDI_CHECK',
  ].join('\n');

  const cleaned = sanitizeSensitiveText(raw, ['POOL_KEY_SECRET_999']);
  for (const forbidden of [
    'SUPER_SECRET_TOKEN_111',
    'supersecret123',
    'COOKIE_A_222',
    'COOKIE_B_333',
    'AKIAIOSFODNN7EXAMPLE',
    'deadbeef1234567890abcdef',
    'dXNlcjpwYXNzU0VDUkVUUjMzMw==',
    'API_SEC_444',
    'REF_TOK_555',
    'XAUTH_666',
    'SIG_777',
    'secret_tail',
    'NESTED_KEY_888',
    '\u001b',
    '\u202e',
  ]) {
    assert.equal(cleaned.includes(forbidden), false, `不应残留敏感或控制字符: ${JSON.stringify(forbidden)}，实际: ${cleaned}`);
  }
});

test('r333-A2 嵌套转义 JSON 100 个连续反斜杠 ReDoS 防护 (< 20ms)', () => {
  const evil = `{\\"signature\\":\\"${'\\'.repeat(100)}not_closed_tail`;
  const t0 = performance.now();
  const res = sanitizeSensitiveText(evil, []);
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 20, `100 个反斜杠脱敏耗时应 < 20ms，实际 ${elapsed.toFixed(2)}ms`);
  assert.equal(res.includes('not_closed_tail'), false, '截断尾残片同样应被脱敏');
});

test('r333-A3 errorSummary 先脱敏后截断再复检与 URL 凭证/查询参数剥除', () => {
  const longWithTailSecret = `${'x'.repeat(480)} "api_key":"TAIL_SECRET_CUT_OFF_BY_500_LIMIT"`;
  const summary = sanitizeErrorSummary(longWithTailSecret, []);
  assert.ok(Array.from(summary).length <= 500);
  assert.equal(summary.includes('TAIL_SECRET'), false);

  assert.equal(
    sanitizeUrlField('https://user:pass@api.example.com/v1/chat?key=sk-1234567890#frag'),
    'https://api.example.com/v1/chat',
  );
  assert.equal(sanitizeUrlField('file:///etc/passwd'), '[invalid-url]');
  assert.equal(sanitizeUrlField('not-a-url'), '[invalid-url]');
});

test('r333-A4 thinking.enabled 完整 5 行真值表与嵌套媒体计数', () => {
  assert.deepEqual(extractRequestSkeleton({ thinking: { type: 'disabled' }, effort: 'high' }).thinking, {
    enabled: false, mode: 'disabled', budgetTokens: null, effort: 'high',
  });
  assert.deepEqual(extractRequestSkeleton({ effort: 'none' }).thinking, {
    enabled: false, mode: 'disabled', budgetTokens: null, effort: 'none',
  });
  assert.deepEqual(extractRequestSkeleton({ thinking: { type: 'enabled', budget_tokens: 1024 } }).thinking, {
    enabled: true, mode: 'enabled', budgetTokens: 1024, effort: null,
  });
  assert.deepEqual(extractRequestSkeleton({ thinking: { type: 'adaptive' } }).thinking, {
    enabled: true, mode: 'adaptive', budgetTokens: null, effort: null,
  });
  assert.deepEqual(extractRequestSkeleton({ output_config: { effort: 'medium' } }).thinking, {
    enabled: true, mode: 'unset', budgetTokens: null, effort: 'medium',
  });
  assert.deepEqual(extractRequestSkeleton({}).thinking, {
    enabled: false, mode: 'unset', budgetTokens: null, effort: null,
  });

  const mediaSkel = extractRequestSkeleton({
    messages: [
      { role: 'user', content: [{ type: 'image', source: { data: 'SECRET_B64' } }] },
      { role: 'user', content: [{ type: 'tool_result', content: [{ type: 'document', source: { data: 'SECRET_PDF' } }] }] },
    ],
  }, 999);
  assert.equal(mediaSkel.hasImages, true);
  assert.equal(mediaSkel.imageCount, 1);
  assert.equal(mediaSkel.hasDocuments, true);
  assert.equal(mediaSkel.documentCount, 1);
  assert.equal(mediaSkel.bodyBytes, 999);
});

test('r333-A5 cacheReadTokens null vs 0 区分、aborted 空错误字段与 4 级裁剪/最小骨架回落', () => {
  assert.deepEqual(normalizeTraceUsage({ inputTokens: 100, outputTokens: 20, cacheReadTokens: null, cacheCreationTokens: null }), {
    inputTokens: 100, outputTokens: 20, cacheReadTokens: null, cacheCreationTokens: null, cacheHitRatio: null,
  });
  assert.deepEqual(normalizeTraceUsage({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheCreationTokens: 0 }), {
    inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheCreationTokens: 0, cacheHitRatio: 0,
  });

  const store = createRequestTraceStore({ capacity: 3, maxEntryBytes: 16 * 1024 });
  const trAborted = store.beginRequestTrace({
    protocol: 'openai',
    transport: 'openai_chat',
    providerName: 'AbortTest',
    upstreamUrl: 'https://api.example.com/v1/chat/completions',
  });
  trAborted.recordAttempt({ slotIndex: 0, hasKey: true });
  const abortedRec = trAborted.finish({
    status: 'aborted',
    errorCategory: 'should_be_cleared',
    errorSubKind: 'should_be_cleared',
    errorSummary: 'should_be_cleared',
  });
  assert.equal(abortedRec.status, 'aborted');
  assert.equal(abortedRec.errorCategory, null);
  assert.equal(abortedRec.errorSubKind, null);
  assert.equal(abortedRec.errorSummary, null);

  // 传小 maxEntryBytes 测试 4 级裁剪与硬回落最小安全骨架
  const fatStore = createRequestTraceStore({ capacity: 5, maxEntryBytes: 700 });
  const trFat = fatStore.beginRequestTrace({
    protocol: 'openai',
    transport: 'openai_chat',
    providerName: 'P'.repeat(120),
    upstreamUrl: `https://api.example.com/${'a'.repeat(200)}`,
    requestedModel: 'm'.repeat(100),
    effectiveModel: 'e'.repeat(100),
    requestBody: { messages: Array.from({ length: 40 }, () => ({ role: 'user', content: 'hi' })) },
  });
  const fatRec = trFat.finish({
    status: 'error',
    httpStatus: 500,
    errorCategory: 'unknown',
    errorSummary: 'E'.repeat(450),
  });
  assert.equal(fatRec.truncated, true);
  assert.equal(fatRec.upstreamUrl, '[truncated]');
  assert.equal(fatRec.errorSummary, '[truncated]');

  // 双出口复检不误伤固定白名单枚举（即使测试密钥为短串 'openai' / 'error'）且替换膨胀后不超限
  const rec = {
    ...abortedRec,
    status: 'error',
    protocol: 'openai',
    transport: 'openai_chat',
    providerName: 'my-secret-tag',
    errorCategory: 'unknown',
    errorSummary: `${'A'.repeat(260)} AAAA1234`,
  };
  const out = sanitizeRecordForOutput(rec, ['openai', 'AAAA1234'], 1024);
  assert.equal(out.protocol, 'openai', '固定枚举字段绝不能被短密钥替换破坏');
  assert.equal(out.transport, 'openai_chat');
  assert.equal(out.errorSummary.includes('AAAA1234'), false);
  assert.ok(Buffer.byteLength(JSON.stringify(out), 'utf8') <= 1024);

  const clamped = enforceEntryByteLimit({ ...rec, errorSummary: 'Z'.repeat(500) }, 1024);
  assert.equal(clamped.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(clamped), 'utf8') <= 1024);
});

test('r333-B1 Worktree 名称校验（无 trim + Windows 保留设备名）与本地时间自动命名', () => {
  for (const bad of [
    '', '  ', ' a', 'a ', '-bad', '.bad', 'a..b', 'end.', 'foo.lock', 'FOO.LOCK',
    'CON', 'con.txt', 'PRN', 'AUX', 'NUL', 'COM1', 'com9.log', 'LPT1', 'lpt9.x',
    'a/b', 'a\\b', 'a'.repeat(65), null, 42,
  ]) {
    assert.equal(isValidWorktreeName(bad), false, `非法名应被拒: ${JSON.stringify(bad)}`);
  }
  for (const ok of ['feature-1', 'feat_2.0', 'CON1', 'a'.repeat(64)]) {
    assert.equal(isValidWorktreeName(ok), true, `合法名应放行: ${ok}`);
  }
  assert.match(generateWorktreeName(), /^wt-\d{8}-\d{6}-[0-9a-f]{4}$/);
});

test('r333-B2 路径祖先 realpath 归一、目录边界子目录判定与 Windows 占用错误识别', async () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r333-unit-')));
  try {
    const wt1 = path.join(base, 'wt-1');
    const wt10 = path.join(base, 'wt-10');
    const wt1Sub = path.join(wt1, 'packages', 'sub');
    fs.mkdirSync(wt1Sub, { recursive: true });
    fs.mkdirSync(wt10, { recursive: true });

    assert.equal(await isSameOrSubWorktreePath(wt1, wt1), true);
    assert.equal(await isSameOrSubWorktreePath(wt1Sub, wt1), true);
    assert.equal(await isSameOrSubWorktreePath(wt10, wt1), false, 'wt-1 不得误命中同前缀兄弟 wt-10');

    const missingLeaf = path.join(base, 'deleted-dir', 'nested');
    const canon = await canonicalizePathWithMissingTail(missingLeaf);
    assert.ok(canon.endsWith(path.join('deleted-dir', 'nested').replace(/\\/g, '/')));

    assert.equal(isPathBusyError({ code: 'EBUSY', message: 'busy' }), true);
    assert.equal(isPathBusyError({ stderr: 'error: Unlink of file foo failed' }), true);
    assert.equal(isPathBusyError({ message: 'normal error' }), false);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('r333-B3 Shell 单引号转义、Windows PowerShell 标注、特殊字符警示与 UNSAFE_BRANCH_NAME', () => {
  assert.equal(quoteShellArg("it's/repo", 'darwin'), "'it'\\''s/repo'");
  assert.equal(quoteShellArg("C:\\it's\\repo", 'win32'), "'C:\\it''s\\repo'");
  assert.equal(quoteShellArg('a\u2019b', 'win32'), "'a\u2019\u2019b'");

  const winMg = buildMergeGuidance({
    root: 'C:\\work\\a&b',
    worktreePath: 'C:\\work\\a&b-worktrees\\wt-1',
    branch: 'gui/wt-1',
    mainBranch: 'main',
    aheadCount: 1,
    behindCount: 0,
    platform: 'win32',
  });
  assert.equal(winMg.canAutoMerge, true);
  assert.equal(winMg.commands.length, 1);
  assert.ok(winMg.steps.some((s) => s.includes('PowerShell') && s.includes('cmd.exe')));
  assert.ok(winMg.steps.some((s) => s.includes('& | < > ^ %')));
  assert.equal(winMg.commands[0].includes('git push'), false);

  const unsafeMg = buildMergeGuidance({
    root: '/tmp/repo',
    worktreePath: '/tmp/repo-worktrees/wt-1',
    branch: 'gui/bad-\u2019branch',
    mainBranch: 'main',
    aheadCount: 2,
    platform: 'darwin',
  });
  assert.equal(unsafeMg.canAutoMerge, false);
  assert.ok(unsafeMg.blockers.includes('UNSAFE_BRANCH_NAME'));
  assert.deepEqual(unsafeMg.commands, []);
});

test('r333-B4 会话列表零 Git Worktree 元数据派生', () => {
  assert.deepEqual(deriveSessionWorktreeMeta('/work/demo', 'main'), { isWorktree: false, worktreeBranch: null });
  assert.deepEqual(deriveSessionWorktreeMeta('/work/demo-worktrees/feat-1/', ''), { isWorktree: true, worktreeBranch: 'gui/feat-1' });
  assert.deepEqual(deriveSessionWorktreeMeta('D:\\proj-worktrees\\win_task\\', null), { isWorktree: true, worktreeBranch: 'gui/win_task' });
  assert.deepEqual(deriveSessionWorktreeMeta('/work/demo/.claude/worktrees/agent-1', ''), { isWorktree: true, worktreeBranch: null });
  assert.deepEqual(deriveSessionWorktreeMeta('/work/demo/.claude/worktrees/agent-1', 'custom/br'), { isWorktree: true, worktreeBranch: 'custom/br' });
});

test('r333-R2-1 URL_EMBEDDED_CREDS_RE 60KiB 多冒号无 @ 输入 ReDoS 压测 (< 50ms)', () => {
  const payload = `https://${'a:'.repeat(30_000)}tail`;
  const t0 = performance.now();
  const out = sanitizeSensitiveText(payload, []);
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 50, `60KiB 多冒号无 @ 输入耗时应 < 50ms，实际 ${elapsed.toFixed(2)}ms`);
  assert.ok(out.startsWith('https://'));
});

test('r333-R2-2 明文凭据 4 类绕过、超 4096 引号、首段引号 Set-Cookie、/i 前缀、URL 百分号编码与 500B 边界脱敏', () => {
  const longSecret = `LONG_TAIL_${'Z'.repeat(4500)}_END_SECRET_MARKER`;
  const raw = [
    'Authorization: Digest username="Mufasa", realm="test", response="deadbeef123456"',
    'Authorization: ApiKey key=SUPER_SECRET_123',
    'Authorization: Bearer token=super_secret_999',
    'Authorization: Bearer "QUOTED_TOKEN_XYZ"',
    'x-api-key: Token "QUOTED_API_KEY_999"',
    'x-api-key: Token id=secret123',
    `{"api_key":"${longSecret}", "ok":true}`,
    'Set-Cookie: "sid=s1"; sessionid=SECRET_COOKIE_2; Path=/',
    'Case variants: SK-UPPERCASE12345678 aizaSyLowerCase1234567890 GHP_UPPERCASETOKEN123456',
    'Encoded: https://api.example.com/v1%3Fapi_key%3DENC_QUERY_SECRET_777%26foo=1',
    'EncodedHeader: Authorization%3A%20Bearer%20ENC_BEARER_SECRET_888%26next=1',
  ].join('\n');

  const cleaned = sanitizeSensitiveText(raw, []);
  for (const forbidden of [
    'Mufasa',
    'deadbeef123456',
    'SUPER_SECRET_123',
    'super_secret_999',
    'QUOTED_TOKEN_XYZ',
    'QUOTED_API_KEY_999',
    'secret123',
    'END_SECRET_MARKER',
    'SECRET_COOKIE_2',
    'SK-UPPERCASE12345678',
    'aizaSyLowerCase1234567890',
    'GHP_UPPERCASETOKEN123456',
    'ENC_QUERY_SECRET_777',
    'ENC_BEARER_SECRET_888',
  ]) {
    assert.equal(cleaned.includes(forbidden), false, `不应泄露明文凭据: ${forbidden}\n实际: ${cleaned.slice(0, 600)}`);
  }
  assert.ok(cleaned.includes('"ok":true'), 'JSON 正常字段不应被超长引号脱敏误吞');

  // 500 字符边界处 JWT 与池密钥先全量脱敏再截断（杜绝切碎 JWT/密钥泄露残片）
  const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJTRUNSRVRfSldUX1BBWUxPQUQifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
  const poolKey = 'sk-pool-boundary-secret-9876543210';
  const boundaryInput = `${'p'.repeat(490)} ${jwt} ${poolKey}`;
  const summary = sanitizeErrorSummary(boundaryInput, [poolKey]);
  assert.ok(Array.from(summary).length <= 500);
  assert.equal(summary.includes('eyJhbGci'), false, '500 字符边界 JWT 残片不得泄露');
  assert.equal(summary.includes('sk-pool-boundary'), false, '500 字符边界池密钥残片不得泄露');

  // stopReason 双出口复检：若经脱敏发生改写（checked !== val）须统一置 null
  const outRec = sanitizeRecordForOutput({
    id: 'r2-sr',
    seq: 1,
    startedAt: 1,
    finishedAt: 2,
    protocol: 'openai',
    transport: 'openai_chat',
    providerName: 'p',
    upstreamUrl: 'https://api.example.com/v1',
    requestedModel: 'm',
    effectiveModel: 'm',
    status: 'ok',
    httpStatus: 200,
    headersMs: 1,
    ttfbMs: 1,
    durationMs: 2,
    stopReason: 'sk-leak-stop-reason-999',
    usage: null,
    keyFailover: { attempts: 1, switchedCount: 0, finalSlot: 'slot#1', triedSlots: ['slot#1'] },
    errorCategory: null,
    errorSubKind: null,
    errorSummary: null,
    requestSkeleton: null,
    truncated: false,
  }, ['sk-leak-stop-reason-999']);
  assert.equal(outRec.stopReason, null);
});

test('r333-R2-3 warmupTraceSecrets 冷启动预热覆盖主/备/停用 Key、备注 label 与 settings.json env（跳过代理占位串）', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r333-warmup-')));
  try {
    const customPath = path.join(tmp, 'custom-providers.json');
    const settingsPath = path.join(tmp, 'settings.json');
    fs.writeFileSync(customPath, JSON.stringify([
      {
        id: 'p1',
        name: 'WarmupProvider',
        type: 'openai',
        apiKey: 'sk-warmup-primary-11111111',
        apiKeys: [
          { id: 'k1', key: 'sk-warmup-backup-disabled-22222222', label: 'WARMUP_REMARK_SECRET_333', enabled: false },
        ],
      },
    ]));
    fs.writeFileSync(settingsPath, JSON.stringify({
      env: {
        ANTHROPIC_API_KEY: 'sk-warmup-settings-env-44444444',
        ANTHROPIC_AUTH_TOKEN: 'sk-openai-proxy',
      },
    }));

    await warmupTraceSecrets({
      customProvidersPath: customPath,
      settingsPath,
      ccSwitchDbPath: path.join(tmp, 'nonexistent-cc-switch.db'),
    });
    const secrets = requestTraceStore.getActiveSecrets();
    assert.ok(secrets.includes('sk-warmup-primary-11111111'));
    assert.ok(secrets.includes('sk-warmup-backup-disabled-22222222'));
    assert.ok(secrets.includes('WARMUP_REMARK_SECRET_333'));
    assert.ok(secrets.includes('sk-warmup-settings-env-44444444'));
    assert.equal(secrets.includes('sk-openai-proxy'), false, '内部代理占位符不得纳入脱敏密钥池');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('r333-R2-4 伪造 .git 文件（non_worktree_git）强制直信校验、绝不经主仓借信任且不误判普通目录为 prunable', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r333-fakegit-')));
  try {
    const trustedMain = path.join(tmp, 'trusted-main');
    const untrustedDir = path.join(tmp, 'untrusted-dir');
    const wtContainer = path.join(tmp, 'trusted-main-worktrees');
    const plainExistingDir = path.join(wtContainer, 'plain-dir');
    const symlinkMain = path.join(tmp, 'sym-main');
    const symlinkWtMissing = path.join(tmp, 'sym-main-worktrees', 'gone-wt');

    fs.mkdirSync(path.join(trustedMain, '.git'), { recursive: true });
    fs.mkdirSync(untrustedDir, { recursive: true });
    fs.mkdirSync(plainExistingDir, { recursive: true });
    fs.mkdirSync(path.join(tmp, 'sym-main-worktrees'), { recursive: true });
    fs.symlinkSync(trustedMain, symlinkMain);

    // 伪造 .git 文件指向已信任主仓 .git 目录
    fs.writeFileSync(path.join(untrustedDir, '.git'), `gitdir: ${path.join(trustedMain, '.git')}\n`);

    let workspaceTrustedCalls = 0;
    let directTrustedCalls = 0;
    const preFake = await resolveWorktreeTrustPrecheck(untrustedDir, {
      isWorkspaceTrustedFn: async () => { workspaceTrustedCalls += 1; return true; },
      isDirectoryDirectlyTrustedFn: async (d) => {
        directTrustedCalls += 1;
        return path.resolve(d) === path.resolve(trustedMain);
      },
    });
    assert.equal(preFake.kind, 'non_worktree_git');
    assert.equal(preFake.trusted, false, '未信任目录放伪造 .git 指针绝不得借用已信任主仓信任');
    assert.equal(workspaceTrustedCalls, 0, 'non_worktree_git 严禁调用会跟随 .git 指针的 isWorkspaceTrusted');
    assert.equal(directTrustedCalls, 1);

    // 已存在的普通非 Git 目录在 allowMissingLeaf:true 时不得误判为 prunable_candidate
    const prePlain = await resolveWorktreeTrustPrecheck(plainExistingDir, {
      allowMissingLeaf: true,
      isWorkspaceTrustedFn: async () => true,
    });
    assert.equal(prePlain.kind, 'not_git');
    assert.equal(prePlain.isGitRepo, false);
    assert.equal(prePlain.isWorktree, false);

    // 软链 candidateMain 不得判为 prunable_candidate
    const preSymMain = await resolveWorktreeTrustPrecheck(symlinkWtMissing, {
      allowMissingLeaf: true,
      isWorkspaceTrustedFn: async () => true,
    });
    assert.equal(preSymMain.kind, 'not_git');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('r333-R2-5 非 $HOME 已登记主仓受管兄弟 Worktree 放行与软链/越界拦截 + isTrustedSync 子目录边界', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r333-outside-')));
  try {
    const fakeHome = path.join(tmp, 'home');
    const extDisk = path.join(tmp, 'ext-disk');
    const mainRepo = path.join(extDisk, 'myrepo');
    const wtContainer = path.join(extDisk, 'myrepo-worktrees');
    const wt1 = path.join(wtContainer, 'wt-1');
    const wt1Sub = path.join(wt1, 'packages', 'app');
    const wt10 = path.join(wtContainer, 'wt-10');
    const plainInContainer = path.join(wtContainer, 'not-a-wt');
    const escapeTarget = path.join(extDisk, 'secret-dir');
    const symWt = path.join(wtContainer, 'sym-wt');

    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(path.join(mainRepo, '.git', 'worktrees', 'wt-1'), { recursive: true });
    fs.mkdirSync(wt1Sub, { recursive: true });
    fs.mkdirSync(wt10, { recursive: true });
    fs.mkdirSync(plainInContainer, { recursive: true });
    fs.mkdirSync(escapeTarget, { recursive: true });
    fs.writeFileSync(path.join(wt1, '.git'), `gitdir: ${path.join(mainRepo, '.git', 'worktrees', 'wt-1')}\n`);
    fs.symlinkSync(escapeTarget, symWt);

    const mockCheckPath = async (p) => ({
      ok: path.resolve(p) === path.resolve(mainRepo),
      code: path.resolve(p) === path.resolve(mainRepo) ? undefined : 'OUTSIDE',
    });

    // 受管兄弟树根、子目录与缺失叶目录（prunable）均放行
    const okRoot = await allowManagedSiblingOutsideHome(wt1, { mustExist: true, home: fakeHome, checkPathFn: mockCheckPath });
    assert.equal(okRoot?.ok, true);
    const okSub = await allowManagedSiblingOutsideHome(wt1Sub, { mustExist: true, home: fakeHome, checkPathFn: mockCheckPath });
    assert.equal(okSub?.ok, true);
    const okPrunable = await allowManagedSiblingOutsideHome(path.join(wtContainer, 'deleted-wt'), { mustExist: false, home: fakeHome, checkPathFn: mockCheckPath });
    assert.equal(okPrunable?.ok, true);

    // 软链逃逸与容器内非 Worktree 普通目录一律拒绝
    assert.equal(await allowManagedSiblingOutsideHome(symWt, { mustExist: true, home: fakeHome, checkPathFn: mockCheckPath }), null);
    assert.equal(await allowManagedSiblingOutsideHome(plainInContainer, { mustExist: true, home: fakeHome, checkPathFn: mockCheckPath }), null);
    assert.equal(await allowManagedSiblingOutsideHome(escapeTarget, { mustExist: true, home: fakeHome, checkPathFn: mockCheckPath }), null);

    // isTrustedSync 支持受管树根及其严格子目录，且 wt-1 不误中 wt-10（先在进程内登记主仓 trusted + 受管映射）
    const { pretrustInProcess } = await import('./helpers/pretrust.mjs');
    await pretrustInProcess(mainRepo);
    recordTrustedManagedWorktree(wt1, mainRepo);
    assert.equal(isTrustedSync(wt1), true);
    assert.equal(isTrustedSync(wt1Sub), true, '受管 Worktree 严格子目录须过 isTrustedSync');
    assert.equal(isTrustedSync(wt10), false, '同前缀兄弟树 wt-10 绝不得误中 wt-1 信任映射');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('r333-R2-6 UNSAFE_PATH_CHARS_RE（\\u2028/\\u2029/零宽）与 buildMergeGuidance root===null 防护', () => {
  for (const ch of ['\u2028', '\u2029', '\u200b', '\ufeff']) {
    const mg = buildMergeGuidance({
      root: `/tmp/repo${ch}evil`,
      worktreePath: '/tmp/repo-worktrees/wt-1',
      branch: 'gui/wt-1',
      mainBranch: 'main',
      aheadCount: 1,
      platform: 'darwin',
    });
    assert.equal(mg.canAutoMerge, false);
    assert.ok(mg.blockers.includes('UNSAFE_BRANCH_NAME'));
    assert.deepEqual(mg.commands, []);
  }

  for (const badRoot of [null, undefined, '', '   ']) {
    const mg = buildMergeGuidance({
      root: badRoot,
      worktreePath: '/tmp/repo-worktrees/wt-1',
      branch: 'gui/wt-1',
      mainBranch: 'main',
      aheadCount: 1,
      platform: 'darwin',
    });
    assert.equal(mg.canAutoMerge, false);
    assert.ok(mg.blockers.includes('MISSING_REPO_ROOT'));
    assert.deepEqual(mg.commands, [], 'root 缺失时绝不得拼出 git -C \'\' 命令');
  }
});

test('r333-R2-7 三路代理非回复/空响应/500B 边界密钥全部落环且先全量脱敏后截断', async () => {
  const { startOpenAIProxy, stopOpenAIProxy, setOpenAIUpstream } = await import('../../server/services/openai-proxy.js');
  const { startAnthropicProxy, stopAnthropicProxy, setAnthropicUpstream } = await import('../../server/services/anthropic-proxy.js');
  const { startGeminiProxy, stopGeminiProxy, setGeminiUpstream } = await import('../../server/services/gemini-proxy.js');

  let handler = (_req, res) => { res.writeHead(200); res.end(''); };
  const upstream = http.createServer((req, res) => handler(req, res));
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upPort = upstream.address().port;

  let oaPort = 0;
  let anPort = 0;
  let gmPort = 0;
  try {
    oaPort = await startOpenAIProxy(0);
    anPort = await startAnthropicProxy(0);
    gmPort = await startGeminiProxy(0);
    requestTraceStore.clear();

    const poolSecret = 'sk-r2-proxy-boundary-secret-99887766';
    const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJSMl9QUk9YWV9KV1QifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';

    // 1) OpenAI 非回复长文本，500 字符边界埋入池密钥与 JWT
    setOpenAIUpstream({
      baseURL: `http://127.0.0.1:${upPort}/v1`,
      providerName: 'R2-OA-Boundary',
      apiKey: poolSecret,
      models: ['m-oa'],
      defaultModel: 'm-oa',
    });
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`${'W'.repeat(492)} ${jwt} ${poolSecret}`);
    };
    const oaRes = await fetch(`http://127.0.0.1:${oaPort}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm-oa', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    });
    await oaRes.text();

    // 2) Gemini 非流式返回非 JSON
    setGeminiUpstream({
      baseURL: `http://127.0.0.1:${upPort}/v1beta`,
      providerName: 'R2-GM-NonJson',
      apiKey: 'AIzaSyR2GeminiTestKey1234567890abcdef',
      models: ['gemini-2.5-flash'],
      defaultModel: 'gemini-2.5-flash',
    });
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(`<html>gateway err ${poolSecret}</html>`);
    };
    const gmRes = await fetch(`http://127.0.0.1:${gmPort}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-2.5-flash', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    });
    await gmRes.text();

    // 3) Anthropic 200 空响应
    setAnthropicUpstream({
      baseURL: `http://127.0.0.1:${upPort}`,
      providerName: 'R2-AN-Empty',
      authToken: 'sk-ant-r2-test-token-12345678',
      models: ['claude-sonnet-4-6'],
      defaultModel: 'claude-sonnet-4-6',
    });
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('');
    };
    const anRes = await fetch(`http://127.0.0.1:${anPort}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    });
    await anRes.text();

    const snap = requestTraceStore.query({ limit: 10 });
    const oaTrace = snap.traces.find((t) => t.providerName === 'R2-OA-Boundary');
    const gmTrace = snap.traces.find((t) => t.providerName === 'R2-GM-NonJson');
    const anTrace = snap.traces.find((t) => t.providerName === 'R2-AN-Empty');
    assert.ok(oaTrace && oaTrace.status === 'error', 'OpenAI 非回复须落环为 error');
    assert.equal(String(oaTrace.errorSummary).includes('eyJhbGci'), false, 'OpenAI 500B 边界 JWT 残片不得泄露');
    assert.equal(String(oaTrace.errorSummary).includes('sk-r2-proxy-boundary'), false, 'OpenAI 500B 边界池密钥残片不得泄露');
    assert.ok(gmTrace && gmTrace.status === 'error', 'Gemini 非 JSON 响应须落环为 error');
    assert.ok(anTrace && anTrace.status === 'error', 'Anthropic 空 200 响应须落环为 error');
  } finally {
    setOpenAIUpstream(null);
    setAnthropicUpstream(null);
    setGeminiUpstream(null);
    await Promise.all([
      stopOpenAIProxy().catch(() => {}),
      stopAnthropicProxy().catch(() => {}),
      stopGeminiProxy().catch(() => {}),
      new Promise((resolve) => upstream.close(() => resolve())),
    ]);
  }
});
