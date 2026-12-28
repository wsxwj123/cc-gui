#!/usr/bin/env node
// r333 白盒单元测试：覆盖请求诊断环脱敏/ReDoS/16KiB裁剪回落/双出口不误伤枚举/真值表，
// 以及 Git Worktree 名称校验/路径规范化/子目录边界/PowerShell转义/UNSAFE_BRANCH_NAME/会话元数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';

import {
  createRequestTraceStore,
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
  quoteShellArg,
  buildMergeGuidance,
  isPathBusyError,
} from '../../server/services/worktree-ops.js';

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
