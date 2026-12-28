#!/usr/bin/env node
// r321 白盒单元测试：覆盖 permission-rule-validate、跨平台路径原语、frontmatter 解析器、
// doctor 输出解析与脱敏、以及 makeCanUseTool / rejudgePendingForMode 的 rule-ask 收紧边界。
// Run: node tests/unit/check-r321-doctor-and-mcp-arg-rules.mjs
import assert from 'node:assert/strict';
import {
  validatePermissionRule,
  validatePermissionsPatch,
  classifyRuleForBadge,
} from '../../server/utils/permission-rule-validate.js';
import {
  isStrictAbsolutePath,
  isStrictlyInsideDir,
  maskHomePath,
  stripWin32Prefix,
  resolveEffectiveConfigDir,
  validateMarkdownFrontmatter,
  sanitizeDoctorText,
  truncateUtf8Bytes,
  parseDoctorOutput,
  VALID_HOOK_EVENTS,
  DOCTOR_MAX_BYTES,
} from '../../server/services/diagnostics.js';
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

console.log(failed ? `\ncheck-r321-doctor-and-mcp-arg-rules: ${failed} 项失败` : '\ncheck-r321-doctor-and-mcp-arg-rules: 全部通过');
process.exit(failed ? 1 : 0);
