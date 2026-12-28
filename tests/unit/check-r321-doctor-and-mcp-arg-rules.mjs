#!/usr/bin/env node
// r321 白盒单元测试：覆盖 permission-rule-validate、跨平台路径原语、frontmatter 解析器、
// doctor 输出解析与脱敏、以及 makeCanUseTool / rejudgePendingForMode 的 rule-ask 收紧边界。
// Run: node tests/unit/check-r321-doctor-and-mcp-arg-rules.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  validatePermissionRule,
  validatePermissionsPatch,
  classifyRuleForBadge,
} from '../../server/utils/permission-rule-validate.js';
import {
  isStrictAbsolutePath,
  isStrictlyInsideDir,
  maskHomePath,
  maskHomeInMessage,
  stripWin32Prefix,
  findEnvKeyEntries,
  resolveEffectiveConfigDir,
  inspectClaudeConfigDir,
  prepareDoctorChildEnv,
  killDoctorTree,
  resolveSafeSubdir,
  scanBrokenConfigs,
  validateMarkdownFrontmatter,
  sanitizeDoctorText,
  truncateUtf8Bytes,
  parseDoctorOutput,
  VALID_HOOK_EVENTS,
  DOCTOR_MAX_BYTES,
} from '../../server/services/diagnostics.js';
import { resolveSettingsPath } from '../../server/routes/settings.js';
import {
  makeCanUseTool,
  rejudgePendingForMode,
  registerSessionRuntimeHooks,
  DONT_ASK_DENY_REASON,
} from '../../server/routes/chat.js';

let failed = 0;
const check = async (name, fn) => {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}\n      ${String(err?.stack || err?.message || err).split('\n').slice(0, 4).join('\n      ')}`);
  }
};

console.log('r321-doctor-and-mcp-arg-rules 白盒单元测试');

// ── 1. permission-rule-validate.js ────────────────────────────────────────

await check('规则校验：5 值 kind、多 __ 首个切分与原串保留', () => {
  const rGen = validatePermissionRule('Bash(git *)', 'allow');
  assert.equal(rGen.valid, true);
  assert.equal(rGen.kind, 'generic');
  assert.equal(rGen.parsed, null);
  assert.equal(rGen.normalized, 'Bash(git *)');

  const rSrv = validatePermissionRule('mcp__github', 'allow');
  assert.equal(rSrv.kind, 'mcp_server');
  assert.deepEqual(rSrv.parsed, { server: 'github' });

  const rTool = validatePermissionRule('mcp__a__b__c', 'ask');
  assert.equal(rTool.kind, 'mcp_tool');
  assert.deepEqual(rTool.parsed, { server: 'a', tool: 'b__c' });

  const rAll = validatePermissionRule('mcp__demo__*', 'allow');
  assert.equal(rAll.kind, 'mcp_server_wildcard');
  assert.deepEqual(rAll.parsed, { server: 'demo', tool: '*', wildcardScope: 'server_all' });

  const rToolGlob = validatePermissionRule('mcp__a__b*__ping', 'allow');
  assert.equal(rToolGlob.valid, true);
  assert.equal(rToolGlob.kind, 'mcp_server_wildcard');
  assert.deepEqual(rToolGlob.parsed, { server: 'a', tool: 'b*__ping', wildcardScope: 'tool_glob' });

  const rSrvGlob = validatePermissionRule('mcp__*', 'deny');
  assert.equal(rSrvGlob.valid, true);
  assert.deepEqual(rSrvGlob.parsed, { server: '*', tool: null, wildcardScope: 'server_glob' });

  const rParam = validatePermissionRule('mcp__demo__ping(C: /secret/*)', 'deny');
  assert.equal(rParam.valid, true);
  assert.equal(rParam.kind, 'mcp_tool_param');
  assert.equal(rParam.normalized, 'mcp__demo__ping(C: /secret/*)');
  assert.deepEqual(rParam.parsed, { server: 'demo', tool: 'ping', param: 'C', pattern: '/secret/*' });
  assert.deepEqual(rParam.warnings, []);

  assert.equal(classifyRuleForBadge('mcp__demo__ping(k:v)', 'deny'), 'mcp_tool_param');
  assert.equal(classifyRuleForBadge('mcp__demo__*', 'allow'), 'mcp_server_wildcard');
});

await check('规则校验：13 类非法错误码与全分支空段拦截', () => {
  const bad = [
    ['deny', 123, 'INVALID_RULE_TYPE'],
    ['deny', '', 'EMPTY_OR_UNTRIMMED_RULE'],
    ['deny', ' Bash(ls)', 'EMPTY_OR_UNTRIMMED_RULE'],
    ['deny', `mcp__d__p(k:${'a'.repeat(1020)})`, 'RULE_TOO_LONG'],
    ['deny', 'mcp__d__p(k:a\nb)', 'CONTROL_CHAR_FORBIDDEN'],
    ['deny', 'mcp__d__p(k:\u202ex)', 'CONTROL_CHAR_FORBIDDEN'],
    ['deny', 'mcp__d__p(k:v', 'MALFORMED_RULE_PARENS'],
    ['deny', 'mcp__d)e__p(k:v)', 'MALFORMED_RULE_PARENS'],
    ['deny', 'mcp__d__p)x', 'MALFORMED_RULE_PARENS'],
    ['allow', 'Bash(   )', 'EMPTY_SPECIFIER'],
    ['deny', 'mcp__d__p(   )', 'EMPTY_SPECIFIER'],
    ['deny', 'mcp__', 'INVALID_MCP_TOOL_NAME'],
    ['deny', 'mcp____b', 'INVALID_MCP_TOOL_NAME'],
    ['deny', 'mcp__a____b', 'INVALID_MCP_TOOL_NAME'],
    ['deny', 'mcp__a__b__', 'INVALID_MCP_TOOL_NAME'],
    ['deny', 'mcp__a____b(k:v)', 'INVALID_MCP_TOOL_NAME'],
    ['deny', 'mcp__a__b__(k:v)', 'INVALID_MCP_TOOL_NAME'],
    ['allow', 'mcp__d__p(k:v)', 'MCP_PARAM_ONLY_DENY_ASK'],
    ['allow', 'mcp__a*__b__c', 'MCP_WILDCARD_SERVER_ONLY_DENY_ASK'],
    ['deny', 'mcp__d(k:v)', 'MCP_PARAM_SINGLE_TOOL_ONLY'],
    ['deny', 'mcp__d__*(k:v)', 'MCP_PARAM_SINGLE_TOOL_ONLY'],
    ['deny', 'mcp__d__p(novalue)', 'MCP_PARAM_MISSING_COLON'],
    ['deny', 'mcp__d__p(:v)', 'MCP_PARAM_INVALID_NAME'],
    ['deny', 'mcp__d__p(a b:v)', 'MCP_PARAM_INVALID_NAME'],
    ['deny', 'mcp__d__p(k:   )', 'MCP_PARAM_EMPTY_VALUE'],
  ];
  for (const [list, rule, expectedCode] of bad) {
    const res = validatePermissionRule(rule, list);
    assert.equal(res.valid, false, `${list}:${String(rule)} 应拦截`);
    assert.equal(res.code, expectedCode, `${list}:${String(rule)} 错误码不符`);
  }
});

await check('规则校验：3 类非阻断警告与 validatePermissionsPatch 各栏独立历史豁免', () => {
  assert.equal(validatePermissionRule('mcp__d__p(C:/secret/*)', 'deny').warnings[0]?.code, 'WIN_DRIVE_AMBIGUOUS');
  assert.equal(validatePermissionRule('mcp__d__p(C:\\secret\\*)', 'deny').warnings[0]?.code, 'WIN_DRIVE_AMBIGUOUS');
  assert.equal(validatePermissionRule('mcp__d__p(path:C:/secret/*)', 'deny').warnings.length, 0);
  assert.equal(validatePermissionRule('mcp__d__p(a:1, b:2)', 'deny').warnings[0]?.code, 'MULTI_PARAM_HINT');
  assert.equal(validatePermissionRule('mcp__d__p(repo:a\\*b)', 'deny').warnings[0]?.code, 'WILDCARD_ESCAPE_HINT');
  assert.equal(validatePermissionRule('mcp__d__p(repo:a?b)', 'deny').warnings[0]?.code, 'WILDCARD_ESCAPE_HINT');

  const prev = { deny: ['mcp__legacy__bad()'], allow: ['mcp__legacy__allow(k:v)'] };
  // 同栏豁免
  assert.equal(validatePermissionsPatch({ deny: ['mcp__legacy__bad()', 'mcp__d__p(k:v)'] }, prev).valid, true);
  // 跨栏搬运被拒
  const cross = validatePermissionsPatch({ ask: ['mcp__legacy__bad()'] }, prev);
  assert.equal(cross.valid, false);
  assert.equal(cross.code, 'EMPTY_SPECIFIER');
  // 原型污染与非纯对象拦截
  assert.equal(validatePermissionsPatch(null, prev).code, 'INVALID_PERMISSIONS_OBJECT');
  assert.equal(validatePermissionsPatch(JSON.parse('{"__proto__":{}}'), prev).code, 'INVALID_PERMISSIONS_OBJECT');
  assert.equal(validatePermissionsPatch({ deny: 'bad' }, prev).code, 'INVALID_PERMISSIONS_OBJECT');
  assert.equal(validatePermissionsPatch({ deny: [1] }, prev).code, 'INVALID_RULE_TYPE');
  assert.equal(
    validatePermissionsPatch({ ask: Array.from({ length: 501 }, (_, i) => `mcp__d__p(id:${i})`) }, prev).code,
    'RULE_LIST_TOO_LARGE',
  );
});

// ── 2. 跨平台路径原语 ────────────────────────────────────────────────────

await check('跨平台路径原语：isStrictAbsolutePath / isStrictlyInsideDir / maskHomePath / resolveEffectiveConfigDir', () => {
  // POSIX
  assert.equal(isStrictAbsolutePath('/Users/alice/.claude', 'darwin'), true);
  assert.equal(isStrictAbsolutePath('./rel', 'darwin'), false);
  assert.equal(isStrictAbsolutePath('~/cfg', 'darwin'), false);
  assert.equal(isStrictAbsolutePath(' /abs', 'darwin'), false);
  assert.equal(isStrictAbsolutePath('/abs\x07x', 'darwin'), false);
  // Windows
  assert.equal(isStrictAbsolutePath('C:\\Users\\alice\\.claude', 'win32'), true);
  assert.equal(isStrictAbsolutePath('D:/work/cfg', 'win32'), true);
  assert.equal(isStrictAbsolutePath('\\\\filesrv\\share\\claude', 'win32'), true);
  assert.equal(isStrictAbsolutePath('/unix-fake', 'win32'), false);
  assert.equal(isStrictAbsolutePath('\\root-rel', 'win32'), false);
  assert.equal(isStrictAbsolutePath('\\\\?\\C:\\Users\\alice', 'win32'), false);
  assert.equal(isStrictAbsolutePath('\\\\.\\PhysicalDrive0', 'win32'), false);
  assert.equal(isStrictAbsolutePath('\\\\\\triple\\share', 'win32'), false);
  assert.equal(isStrictAbsolutePath('\\\\..\\share', 'win32'), false);
  assert.equal(isStrictAbsolutePath('\\\\host\\  ', 'win32'), false);
  assert.equal(isStrictAbsolutePath('C:\\bad?path', 'win32'), false);

  // stripWin32Prefix + isStrictlyInsideDir
  assert.equal(stripWin32Prefix('\\\\?\\UNC\\srv\\share\\a'), '\\\\srv\\share\\a');
  assert.equal(stripWin32Prefix('\\\\?\\C:\\Users\\a'), 'C:\\Users\\a');
  assert.equal(isStrictlyInsideDir('C:\\Users\\Alice\\.claude', '\\\\?\\c:\\users\\alice\\.claude\\agents\\a.md', { platform: 'win32' }), true);
  assert.equal(isStrictlyInsideDir('C:\\Users\\Alice\\.claude', 'C:\\Users\\Alice\\.claude', { platform: 'win32' }), false);
  assert.equal(isStrictlyInsideDir('C:\\Users\\Alice\\.claude', 'C:\\Users\\Alice\\.claude2\\a.md', { platform: 'win32' }), false);
  assert.equal(isStrictlyInsideDir('/home/u/.claude', '/home/u/.claude/agents/a.md', { platform: 'linux' }), true);
  assert.equal(isStrictlyInsideDir('/home/u/.claude', '/home/u/.claude-evil/a.md', { platform: 'linux' }), false);

  // maskHomePath
  assert.equal(maskHomePath('/Users/alice/.claude/agents/a.md', '/Users/alice/', 'darwin'), '~/.claude/agents/a.md');
  assert.equal(maskHomePath('c:/Users/Alice/.claude/a.md', 'C:\\Users\\Alice\\', 'win32'), '~\\.claude\\a.md');
  assert.equal(maskHomePath('/etc/hosts', '/Users/alice', 'darwin'), '/etc/hosts');

  // resolveEffectiveConfigDir
  assert.equal(resolveEffectiveConfigDir({ CLAUDE_CONFIG_DIR: '/custom/cfg' }, '/Users/a', 'darwin'), '/custom/cfg');
  assert.equal(resolveEffectiveConfigDir({ CLAUDE_CONFIG_DIR: '~/bad' }, '/Users/a', 'darwin'), '/Users/a/.claude');
  assert.equal(resolveEffectiveConfigDir({ CLAUDE_CONFIG_DIR: '' }, '/Users/a', 'darwin'), '/Users/a/.claude');
  assert.equal(VALID_HOOK_EVENTS.size, 35);
});

// ── 3. validateMarkdownFrontmatter ───────────────────────────────────────

await check('Frontmatter 解析器：合法多行/引号/流式防误报与各类损坏准确拦截', () => {
  const validComplex = [
    '\uFEFF---',
    'name: my-agent',
    'description: |-',
    '  line 1',
    '  ---',
    '  line 2',
    'title: "hello # not comment" # trailing comment',
    "nick: 'it''s fine'",
    'tags: [',
    '  "a", "b"',
    ']',
    'note: unquoted [v2] with "quotes"',
    '---',
    'body',
  ].join('\n');
  assert.equal(validateMarkdownFrontmatter(validComplex, { kind: 'agent' }).ok, true);

  assert.equal(validateMarkdownFrontmatter('no header', { kind: 'agent' }).reasonCode, 'MISSING_FRONTMATTER');
  assert.equal(validateMarkdownFrontmatter('---\nname: a\ndescription: b\n', { kind: 'agent' }).reasonCode, 'UNCLOSED_FRONTMATTER');
  assert.equal(validateMarkdownFrontmatter('---\nname: "bad" trailing\ndescription: b\n---\n', { kind: 'agent' }).reasonCode, 'INVALID_FRONTMATTER_YAML');
  assert.equal(validateMarkdownFrontmatter('---\nname: a\ndescription: [unclosed\n---\n', { kind: 'agent' }).reasonCode, 'INVALID_FRONTMATTER_YAML');
  assert.equal(validateMarkdownFrontmatter('---\nname: a\ndescription: "   "\n---\n', { kind: 'agent' }).reasonCode, 'MISSING_REQUIRED_FIELD');
  assert.equal(validateMarkdownFrontmatter('---\nname: a\ndescription: |\n   \n---\n', { kind: 'agent' }).reasonCode, 'MISSING_REQUIRED_FIELD');
  assert.equal(validateMarkdownFrontmatter('---\nmeta:\n  name: inner\n  description: inner\n---\n', { kind: 'agent' }).reasonCode, 'MISSING_REQUIRED_FIELD');
  assert.equal(validateMarkdownFrontmatter('---\nname: a/b\ndescription: ok\n---\n', { kind: 'agent' }).reasonCode, 'INVALID_NAME');
  const wsName = validateMarkdownFrontmatter('---\nname: Code Reviewer\ndescription: ok\n---\n', { kind: 'agent' });
  assert.equal(wsName.ok, false);
  assert.equal(wsName.reasonCode, 'AGENT_NAME_WHITESPACE');
  assert.equal(wsName.severity, 'warning');
});

// ── 4. parseDoctorOutput / sanitizeDoctorText / truncateUtf8Bytes ────────

await check('Doctor 解析与脱敏：17 类凭据、小数秒连通性与 UTF-8 边界 256KB 截断', () => {
  const dirty = [
    'Diagnostics',
    ' └ Currently running: npm-global (2.1.358)',
    ' └ Platform: darwin-arm64',
    '',
    'Connectivity',
    ' └ API (api.anthropic.com): answered HTTP 200 in 1.25 s',
    '',
    'Warnings',
    ' └ \x1b[31merr\x1b[0m \u202e sk-ant-api03-TESTSECRET123456 bearer MyLowerToken999 {"x-api-key": "JsonKey888"}',
    ' └ https://u:pwSecret@host.test/p?api_key=QKey1&secret=QSec2 ghp_1234567890abcdef123456',
    ' └ {"ANTHROPIC_API_KEY": "EnvJsonSecret1"} OPENAI_API_KEY=OpenAiSecret2',
  ].join('\n');

  const parsed = parseDoctorOutput(dirty, ' \x1b[33mwarn\x1b[0m Basic dXNlcjpwYXNz ');
  assert.equal(parsed.hasValidReport, true);
  assert.equal(parsed.connectivity.status, 'ok');
  assert.equal(parsed.connectivity.httpStatus, 200);
  assert.equal(parsed.connectivity.latencyMs, 1250);
  assert.equal(parsed.connectivity.host, 'api.anthropic.com');
  assert.equal(parsed.summary.running, 'npm-global (2.1.358)');
  const all = JSON.stringify(parsed);
  for (const s of ['TESTSECRET123456', 'MyLowerToken999', 'JsonKey888', 'pwSecret', 'QKey1', 'QSec2', '1234567890abcdef123456', 'EnvJsonSecret1', 'OpenAiSecret2', 'dXNlcjpwYXNz']) {
    assert.equal(all.includes(s), false, `不应泄露 ${s}`);
  }
  assert.equal(/\x1b\[|[\u202a-\u202e\u2066-\u2069]/.test(all), false);

  // UTF-8 字符边界截断
  const big = '中文测试-'.repeat(30_000);
  const capped = truncateUtf8Bytes(big, DOCTOR_MAX_BYTES);
  assert.equal(capped.truncated, true);
  assert.ok(Buffer.byteLength(capped.text, 'utf8') <= DOCTOR_MAX_BYTES);
  assert.equal(capped.text.includes('\uFFFD'), false);
  assert.equal(sanitizeDoctorText('GH_TOKEN=gh_secret_value').includes('gh_secret_value'), false);
});

// ── 5. makeCanUseTool & rejudgePendingForMode 逻辑边界 ───────────────────

await check('运行时权限收紧：isRuleAsk 覆盖 sessionAutoAllow / dontAsk / headless / plan 不放宽及切档重裁', async () => {
  // 5.1 顶层 isSessionAutoAllowed 不得绕过 isRuleAsk
  const regFn = () => null;
  const unhook = registerSessionRuntimeHooks({ sessionOptions: regFn });
  try {
    const lines = [];
    const slot = {
      guiMode: 'dontAsk',
      sessionId: 'sid-r321-unit',
      cwd: process.cwd(),
      listeners: new Set([(l) => lines.push(JSON.parse(l))]),
      earlyLines: [],
      sessionAutoAllow: { hook: regFn, names: new Set(['mcp__demo__ping']) },
    };
    const canUse = makeCanUseTool(slot);
    // 无 rule 标记时，槽级放行正常生效
    const allowRes = await canUse('mcp__demo__ping', { repo: 'ok' }, {});
    assert.equal(allowRes.behavior, 'allow');
    // 命中 decisionReasonType: 'rule' 时，dontAsk 必须确定性拒绝且合成 permission_denied
    const denyRes = await canUse('mcp__demo__ping', { repo: 'prod' }, { decisionReasonType: 'rule', toolUseID: 'tu-1' });
    assert.equal(denyRes.behavior, 'deny');
    assert.equal(denyRes.message, DONT_ASK_DENY_REASON);
    assert.ok(lines.some((l) => l.subtype === 'permission_denied' && l.tool_use_id === 'tu-1'));

    // 兼容 decisionReason: { type: 'rule', message: '...' } 嵌套形态 + 无头自动化拒绝
    const headlessSlot = {
      guiMode: 'bypassPermissions',
      headless: true,
      sessionId: 'sid-r321-headless',
      cwd: process.cwd(),
      listeners: new Set(),
      earlyLines: [],
    };
    const canUseHeadless = makeCanUseTool(headlessSlot);
    const hlRes = await canUseHeadless('mcp__demo__ping', { repo: 'prod' }, {
      decisionReason: { type: 'rule', message: 'Matched ask rule' },
      toolUseID: 'tu-hl',
    });
    assert.equal(hlRes.behavior, 'deny');

    // plan 模式下源文件 Edit 即使命中 isRuleAsk 仍维持直接拒绝（绝不反向放宽为弹卡）
    const planLines = [];
    const planSlot = {
      guiMode: 'plan',
      sessionId: 'sid-r321-plan',
      cwd: process.cwd(),
      listeners: new Set([(l) => planLines.push(JSON.parse(l))]),
      earlyLines: [],
    };
    const planRes = await makeCanUseTool(planSlot)('Edit', { file_path: '/tmp/app.js' }, { decisionReasonType: 'rule', toolUseID: 'tu-plan' });
    assert.equal(planRes.behavior, 'deny');
    assert.ok(planRes.message.includes('规划模式'));
  } finally {
    unhook();
  }

  // 5.2 rejudgePendingForMode 对 decisionReasonType === 'rule' 的对称约束
  const mcpAskReq = { toolName: 'mcp__demo__ping', toolInput: { repo: 'prod' }, decisionReasonType: 'rule' };
  assert.equal(rejudgePendingForMode('bypassPermissions', mcpAskReq), null, 'bypassPermissions 下 rule-ask 必须留卡');
  assert.equal(rejudgePendingForMode('acceptEdits', mcpAskReq), null, 'acceptEdits 下 rule-ask 必须留卡');
  assert.equal(rejudgePendingForMode('default', mcpAskReq), null, 'default 下 rule-ask 必须留卡');
  assert.equal(rejudgePendingForMode('auto', mcpAskReq), null, 'auto 下 rule-ask 必须留卡');
  assert.equal(rejudgePendingForMode('plan', mcpAskReq), null, 'plan 下无硬拒绝的 MCP rule-ask 必须留卡');
  assert.equal(rejudgePendingForMode('dontAsk', mcpAskReq)?.decision, 'deny', 'dontAsk 下 rule-ask 必须自动拒绝');

  const editAskReq = { toolName: 'Edit', toolInput: { file_path: '/tmp/app.js' }, decisionReasonType: 'rule' };
  assert.equal(rejudgePendingForMode('plan', editAskReq)?.decision, 'deny', 'plan 下写源码命中 rule-ask 必须维持硬拒绝');
  assert.equal(rejudgePendingForMode('bypassPermissions', editAskReq), null, 'bypassPermissions 下 Edit rule-ask 必须留卡');
});

// ── 6. R1 审计修复专项测试：ReDoS 线性性能、Windows 大小写 env、TOCTOU 真实路径复核 ──

await check('R1 重要-1 (A3 ReDoS)：256 KB 空格无 # frontmatter 与 256 KB 换行加空格 parseDoctorOutput 均 <500ms 完成', () => {
  // 1) Frontmatter 256 KB 空格无 # 标量（旧 /\s+#.*$/ 触发 O(N^2) 回溯 >30s）
  const hugeSpaces = 'a' + ' '.repeat(256 * 1024) + 'b';
  const fmText = `---\nname: redos-agent\ndescription: ${hugeSpaces}\n---\nbody\n`;
  const t0 = performance.now();
  const fmRes = validateMarkdownFrontmatter(fmText, { kind: 'agent' });
  const dtFm = performance.now() - t0;
  assert.equal(fmRes.ok, true);
  assert.ok(dtFm < 500, `Frontmatter 256KB 空格行耗时应 <500ms，实际=${dtFm.toFixed(1)}ms`);

  // 验证行尾空白后 # 注释仍正确剥离，但字面紧贴 # 不误切
  const hashRes = validateMarkdownFrontmatter('---\nname: c#sharp\ndescription: desc#tag # trailing comment\n---\n', { kind: 'agent' });
  assert.equal(hashRes.ok, true);
  assert.equal(hashRes.fields.name, 'c#sharp');
  assert.equal(hashRes.fields.description, 'desc#tag');

  // 2) Doctor 256 KB 换行加空格无匹配节头（旧 /(?:^|\n)\s*Diagnostics\s*(?:\n|$)/i 触发 O(N^2) 回溯 >40s）
  const hugeNewlines = ' \n'.repeat(131_072);
  const t1 = performance.now();
  const docRes = parseDoctorOutput(hugeNewlines);
  const dtDoc = performance.now() - t1;
  assert.equal(docRes.hasValidReport, false);
  assert.ok(dtDoc < 500, `parseDoctorOutput 256KB 换行加空格耗时应 <500ms，实际=${dtDoc.toFixed(1)}ms`);
});

await check('R1 重要-2 (A1/Windows 大小写 env)：win32 下 Claude_Config_Dir 变体在检测、回落、路径拼接与 childEnv 清洗中全覆盖', async () => {
  // findEnvKeyEntries
  assert.equal(findEnvKeyEntries({ Claude_Config_Dir: '~/bad' }, 'CLAUDE_CONFIG_DIR', 'win32').length, 1);
  assert.equal(findEnvKeyEntries({ Claude_Config_Dir: '~/bad' }, 'CLAUDE_CONFIG_DIR', 'darwin').length, 0);

  // resolveEffectiveConfigDir + resolveSettingsPath
  assert.equal(
    resolveEffectiveConfigDir({ Claude_Config_Dir: 'C:\\Users\\Alice\\custom' }, 'C:\\Users\\Alice', 'win32'),
    'C:\\Users\\Alice\\custom',
  );
  assert.equal(
    resolveSettingsPath({ Claude_Config_Dir: 'C:\\Users\\Alice\\custom' }, 'C:\\Users\\Alice', 'win32'),
    'C:\\Users\\Alice\\custom\\settings.json',
  );
  assert.equal(
    resolveEffectiveConfigDir({ Claude_Config_Dir: '~/bad' }, 'C:\\Users\\Alice', 'win32'),
    'C:\\Users\\Alice\\.claude',
  );
  // 同一 env 对象同时含合法与非法大小写变体：保守回落默认目录
  assert.equal(
    resolveEffectiveConfigDir({ CLAUDE_CONFIG_DIR: 'C:\\Users\\Alice\\ok', claude_config_dir: '~/bad' }, 'C:\\Users\\Alice', 'win32'),
    'C:\\Users\\Alice\\.claude',
  );

  // inspectClaudeConfigDir（纯内存/不存在目录只检 process_env 变体 + suggestedPath 清洗 bidi）
  const insp1 = await inspectClaudeConfigDir({
    env: { Claude_Config_Dir: '~/bad' },
    home: 'C:\\Users\\Alice',
    platform: 'win32',
  });
  assert.equal(insp1.status, 'error');
  assert.equal(insp1.usingFallbackDefault, true);
  assert.equal(insp1.issues.length, 1);
  assert.equal(insp1.issues[0].code, 'UNEXPANDED_TILDE');
  assert.equal(insp1.issues[0].suggestedPath, 'C:\\Users\\Alice\\bad');

  // suggestedPath 剥除双向控制字符
  const inspBidi = await inspectClaudeConfigDir({
    env: { Claude_Config_Dir: '~/sub\u202edir' },
    home: 'C:\\Users\\Alice',
    platform: 'win32',
  });
  assert.equal(inspBidi.issues[0].code, 'UNEXPANDED_TILDE');
  assert.equal(/[\u202a-\u202e\u2066-\u2069]/.test(inspBidi.issues[0].suggestedPath || ''), false);

  // 同一 env 存在合法 + 非法两个大小写变体时不得漏检非法值
  const inspMulti = await inspectClaudeConfigDir({
    env: { CLAUDE_CONFIG_DIR: 'C:\\Users\\Alice\\ok', claude_config_dir: '~/evil' },
    home: 'C:\\Users\\Alice',
    platform: 'win32',
  });
  assert.equal(inspMulti.status, 'error');
  assert.equal(inspMulti.usingFallbackDefault, true);
  assert.ok(inspMulti.issues.some((i) => i.code === 'UNEXPANDED_TILDE'));

  // prepareDoctorChildEnv：Windows 下大小写变体全清理 + env 注入一致
  const cBad = prepareDoctorChildEnv({
    env: { Claude_Config_Dir: '~/bad' },
    platform: 'win32',
    baseCleanEnv: { PATH: 'C:\\Windows', claude_config_dir: 'C:\\old' },
  });
  assert.equal(cBad.configDirSanitized, true);
  assert.equal(findEnvKeyEntries(cBad.childEnv, 'CLAUDE_CONFIG_DIR', 'win32').length, 0);

  const cEmpty = prepareDoctorChildEnv({
    env: { claude_config_dir: '' },
    platform: 'win32',
    baseCleanEnv: { PATH: 'C:\\Windows', Claude_Config_Dir: '~/stale' },
  });
  assert.equal(cEmpty.configDirSanitized, false);
  assert.equal(findEnvKeyEntries(cEmpty.childEnv, 'CLAUDE_CONFIG_DIR', 'win32').length, 0);

  const cValid = prepareDoctorChildEnv({
    env: { Claude_Config_Dir: 'C:\\Users\\Alice\\ok' },
    platform: 'win32',
    baseCleanEnv: { PATH: 'C:\\Windows' },
  });
  assert.equal(cValid.configDirSanitized, false);
  assert.equal(cValid.childEnv.CLAUDE_CONFIG_DIR, 'C:\\Users\\Alice\\ok');
  assert.equal(Object.hasOwn(cValid.childEnv, 'Claude_Config_Dir'), false);

  const cMixed = prepareDoctorChildEnv({
    env: { CLAUDE_CONFIG_DIR: 'C:\\Users\\Alice\\ok', claude_config_dir: '~/bad' },
    platform: 'win32',
    baseCleanEnv: { PATH: 'C:\\Windows' },
  });
  assert.equal(cMixed.configDirSanitized, true);
  assert.equal(findEnvKeyEntries(cMixed.childEnv, 'CLAUDE_CONFIG_DIR', 'win32').length, 0);
});

await check('R1 重要-3 (B6 TOCTOU)：resolveSafeSubdir 非软链逃逸复核与软链目录走真实路径遍历', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r321-toctou-unit-')));
  try {
    const homeDir = path.join(tmp, 'home');
    const anchor = path.join(homeDir, '.claude');
    const outsideDir = path.join(tmp, 'outside');
    const outsideSub = path.join(outsideDir, 'sub-dir');
    fs.mkdirSync(anchor, { recursive: true });
    fs.mkdirSync(outsideSub, { recursive: true });

    let canSymlink = true;
    try {
      fs.symlinkSync(outsideDir, path.join(tmp, 'via-link'), 'dir');
    } catch {
      canSymlink = false;
    }

    if (canSymlink) {
      // 1) 父路径含软链、目标 sub-dir 自身非软链 → resolveSafeSubdir 非软链分支经 realpath 复核拦截
      const escapeRes = await resolveSafeSubdir(path.join(tmp, 'via-link', 'sub-dir'), anchor);
      assert.equal(escapeRes.error?.reasonCode, 'SYMLINK_OUTSIDE_ROOT');

      // 2) 锚点内合法软链目录 agents -> real-agents、skills -> real-skills：通过真实路径扫描且 displayPath 保持逻辑脱敏路径
      const realAgents = path.join(anchor, 'real-agents');
      const realSkills = path.join(anchor, 'real-skills');
      fs.mkdirSync(realAgents, { recursive: true });
      fs.mkdirSync(path.join(realSkills, 's1'), { recursive: true });
      fs.writeFileSync(path.join(realAgents, 'bad-in-link.md'), 'no frontmatter', 'utf8');
      fs.symlinkSync(realAgents, path.join(anchor, 'agents'), 'dir');
      fs.symlinkSync(realSkills, path.join(anchor, 'skills'), 'dir');

      const broken = await scanBrokenConfigs({ env: {}, home: homeDir });
      assert.ok(broken.agents.some((a) => a.reasonCode === 'MISSING_FRONTMATTER' && (a.displayPath.endsWith('agents/bad-in-link.md') || a.displayPath.endsWith('agents\\bad-in-link.md'))));
      assert.ok(broken.skills.some((s) => s.reasonCode === 'MISSING_SKILL_MD' && (s.displayPath.endsWith('skills/s1') || s.displayPath.endsWith('skills\\s1'))));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

// ── 7. R2 审计修复专项测试：多行流式 O(N)、超长凭据无泄露与不跨行吞标题、Win UNC/路径脱敏 ──

await check('R2 重要-1 (A3 多行流式 O(N))：250 KB（~125,000 行）多行流式集合 frontmatter 在 <300ms 内完成', () => {
  const manyLines = ['---', 'name: flow-agent', 'description: valid', 'tags: ['];
  for (let i = 0; i < 125_000; i += 1) manyLines.push('1,');
  manyLines.push('2]', '---', 'body');
  const text = manyLines.join('\n');
  assert.ok(Buffer.byteLength(text, 'utf8') >= 250_000);
  const t0 = performance.now();
  const res = validateMarkdownFrontmatter(text, { kind: 'agent' });
  const dt = performance.now() - t0;
  assert.equal(res.ok, true);
  assert.ok(dt < 300, `250 KB 多行流式集合解析应 <300ms，实际=${dt.toFixed(1)}ms`);
});

await check('R2 重要-3 (B9 凭据脱敏)：3000 字符 Bearer/sk-* 零尾部泄露、不跨行吞 Diagnostics 节标题、覆盖 gho_*/ASIA*', () => {
  const longBearerTail = 'TAIL_NEVER_LEAK_3000_BEARER';
  const longBearer = `${'A'.repeat(3000)}${longBearerTail}`;
  const longSkTail = 'TAIL_NEVER_LEAK_3000_SK';
  const longSk = `sk-${'B'.repeat(3000)}${longSkTail}`;
  const sample = [
    'Auth mode: Basic',
    'Diagnostics',
    ' └ Currently running: npm-global (2.1.358)',
    '',
    'Connectivity',
    ' └ API (127.0.0.1): answered HTTP 200 in 1 ms',
    '',
    'Warnings',
    ` └ Authorization: Bearer ${longBearer}`,
    ` └ token=${longSk}`,
    ' └ gho_1234567890abcdef123456 ASIAIOSFODNN7EXAMPLE',
    ' └ x-api-key:',
    'Diagnostics',
  ].join('\n');

  const parsed = parseDoctorOutput(sample);
  assert.equal(parsed.hasValidReport, true, 'Basic 换行后的 Diagnostics 节标题绝不可被跨行误吞');
  assert.equal(parsed.summary.running, 'npm-global (2.1.358)');
  assert.equal(parsed.rawOutput.includes(longBearerTail), false, '3000 字符超长 Bearer 尾部不得泄露');
  assert.equal(parsed.rawOutput.includes(longSkTail), false, '3000 字符超长 sk-* 尾部不得泄露');
  assert.equal(parsed.rawOutput.includes('1234567890abcdef123456'), false, 'gho_* 令牌须脱敏');
  assert.equal(parsed.rawOutput.includes('ASIAIOSFODNN7EXAMPLE'), false, 'ASIA* AWS STS 凭据须脱敏');
  assert.ok(parsed.rawOutput.includes('Auth mode: Basic\nDiagnostics'), 'Basic 行尾换行后 Diagnostics 必须完整保留');
  assert.ok(parsed.rawOutput.includes('x-api-key:\nDiagnostics'), 'x-api-key 空值换行后 Diagnostics 必须完整保留');
});

await check('R2 小建议-4：Windows UNC 共享名收口与 maskHomeInMessage win32 正反斜杠脱敏', () => {
  assert.equal(isStrictAbsolutePath('\\\\host\\ . ', 'win32'), false);
  assert.equal(isStrictAbsolutePath('\\\\host\\ .. ', 'win32'), false);
  assert.equal(isStrictAbsolutePath('\\\\host\\ share', 'win32'), false);
  assert.equal(isStrictAbsolutePath('\\\\host\\share ', 'win32'), false);
  assert.equal(isStrictAbsolutePath('\\\\host\\share\\sub', 'win32'), true);

  assert.equal(
    maskHomeInMessage('spawn EACCES C:/Users/Alice/bin/claude and C:\\Users\\Alice\\cfg', 'C:\\Users\\Alice', 'win32'),
    'spawn EACCES ~/bin/claude and ~\\cfg',
  );
  assert.equal(
    maskHomeInMessage('spawn EACCES c:/users/alice/bin/claude', 'C:\\Users\\Alice\\', 'win32'),
    'spawn EACCES ~/bin/claude',
  );
});

await check('跨平台审查必修-1：win32 下 killDoctorTree 异步调用 taskkillExePath(env) 且 diagnostics.js 不含同步强杀', () => {
  const calls = [];
  let unrefCalled = false;
  let errorEventRegistered = false;
  const spawnFn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return {
      on(ev, fn) {
        if (ev === 'error' && typeof fn === 'function') errorEventRegistered = true;
      },
      unref() {
        unrefCalled = true;
      },
    };
  };

  killDoctorTree(12345, 'win32', { spawnFn, env: { SystemRoot: 'D:\\Win' } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'D:\\Win\\System32\\taskkill.exe');
  assert.deepEqual(calls[0].args, ['/F', '/T', '/PID', '12345']);
  assert.equal(calls[0].opts?.stdio, 'ignore');
  assert.equal(calls[0].opts?.windowsHide, true);
  assert.equal(unrefCalled, true);
  assert.equal(errorEventRegistered, true);

  // 非法 pid 不触发调用；spawnFn 同步抛错时安全吞掉
  killDoctorTree(0, 'win32', { spawnFn, env: { SystemRoot: 'D:\\Win' } });
  killDoctorTree(-5, 'win32', { spawnFn, env: { SystemRoot: 'D:\\Win' } });
  assert.equal(calls.length, 1);
  assert.doesNotThrow(() => {
    killDoctorTree(12345, 'win32', {
      spawnFn: () => { throw new Error('boom'); },
      env: { SystemRoot: 'D:\\Win' },
    });
  });

  // 源码静态断言：diagnostics.js 不含 execFileSync 且不导入 killTreeByPid
  const diagSrc = fs.readFileSync(new URL('../../server/services/diagnostics.js', import.meta.url), 'utf8');
  assert.equal(diagSrc.includes('execFileSync'), false, 'diagnostics.js 不得包含 execFileSync');
  assert.equal(diagSrc.includes('killTreeByPid'), false, 'diagnostics.js 不得导入或引用 killTreeByPid');
});

console.log(failed ? `\ncheck-r321-doctor-and-mcp-arg-rules: ${failed} 项失败` : '\ncheck-r321-doctor-and-mcp-arg-rules: 全部通过');
process.exit(failed ? 1 : 0);
