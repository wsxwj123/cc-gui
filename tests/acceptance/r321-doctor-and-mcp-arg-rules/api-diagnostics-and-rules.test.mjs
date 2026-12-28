// r321-doctor-and-mcp-arg-rules 黑盒验收测试（HTTP API / 磁盘状态 / 子进程隔离 / 运行时权限）
// 严格仅通过对外接口调用，零项目内部模块导入。共 19 条（T01–T19），配合 ui.spec.mjs（T20–T22）合计 22 条。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  WIN_SDK_FAKE_CLI_SKIP,
  WORKTREE,
  createIsolatedServer,
  makeStandardDoctorReport,
  sleep,
  uniq,
  waitFor,
} from './helpers/harness.mjs';

const IS_WIN = process.platform === 'win32';

function snapshotTree(rootDir) {
  const out = new Map();
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      const rel = path.relative(rootDir, full);
      if (ent.isSymbolicLink()) {
        out.set(rel, `symlink:${fs.readlinkSync(full)}`);
      } else if (ent.isDirectory()) {
        out.set(rel, 'dir');
        walk(full);
      } else {
        out.set(rel, `file:${fs.readFileSync(full).toString('base64')}`);
      }
    }
  };
  walk(rootDir);
  return out;
}

function trySymlink(target, linkPath, type = 'file') {
  try {
    fs.symlinkSync(target, linkPath, type);
    return true;
  } catch (err) {
    if (IS_WIN && (err.code === 'EPERM' || err.code === 'EACCES')) return false;
    throw err;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

// ============================================================================
// 一、GET /api/diagnostics/local 本地只读诊断（T01–T05）
// ============================================================================

test('T01 [本地诊断·主路径/防误报/只读/零敏感env泄露] 正常配置含多行frontmatter与中文空格cwd零误报、不改盘不启CLI、不泄露无关env', async () => {
  const SECRET_ENV_VAL = 'sk-ant-api03-SHOULD_NEVER_LEAK_T01';
  const SECRET_SETTINGS_VAL = 'ghp_SETTINGS_SECRET_NEVER_LEAK_T01';
  const inst = await createIsolatedServer('t01', {
    workspaceName: '项目 测试 T01',
    extraEnv: {
      ANTHROPIC_API_KEY: SECRET_ENV_VAL,
      OPENAI_API_KEY: 'sk-openai-NEVER_LEAK_T01',
    },
    initialSettings: {
      env: {
        GITHUB_TOKEN: SECRET_SETTINGS_VAL,
      },
      hooks: {
        PreToolUse: [
          { matcher: 'Bash|Edit', hooks: [{ type: 'command', command: 'echo ok', timeout: 5 }] },
        ],
        PreSkillShellCommand: [
          { matcher: '*', hooks: [{ type: 'prompt', prompt: 'check' }] },
        ],
        DirectoryAdded: [
          { matcher: '', hooks: [{ type: 'http', url: 'https://example.com/hook' }] },
        ],
        PostModelSwitch: [
          { hooks: [{ type: 'mcp_tool', server: 'demo', tool: 'ping' }] },
        ],
      },
    },
  });

  try {
    const userAgents = path.join(inst.home, '.claude', 'agents');
    const userSkills = path.join(inst.home, '.claude', 'skills');
    const projAgents = path.join(inst.ws, '.claude', 'agents');
    const projSkills = path.join(inst.ws, '.claude', 'skills');
    fs.mkdirSync(userAgents, { recursive: true });
    fs.mkdirSync(userSkills, { recursive: true });
    fs.mkdirSync(projAgents, { recursive: true });
    fs.mkdirSync(projSkills, { recursive: true });

    // 覆盖全部合法防误报结构：多行 | / > 块标量（含缩进 ---）、引号标量行尾 # 注释、跨行流式数组/对象、单引号 '' 转义、未引号含 [v2] 与引号
    fs.writeFileSync(
      path.join(userAgents, 'complex-valid.md'),
      [
        '---',
        'name: complex-agent',
        'description: |',
        '  第一行说明，含缩进分隔线：',
        '  ---',
        '  第二行继续描述',
        'summary: >',
        '  折叠多行文本',
        'label: "quoted # not comment" # trailing comment',
        "single_quote: 'it''s valid'",
        'tags: [',
        '  "alpha",',
        '  "beta"',
        ']',
        'meta: {',
        '  tier: "pro"',
        '}',
        'note: unquoted [v2] with "quotes" inside',
        '---',
        '# 正文内容',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(userAgents, 'valid-json.json'),
      JSON.stringify({ name: 'json-agent', description: 'valid json agent' }),
      'utf8',
    );
    // 被跳过条目：隐藏文件/目录、node_modules、skills 顶层普通文件与下划线目录
    fs.writeFileSync(path.join(userAgents, '.hidden-bad.md'), 'no frontmatter', 'utf8');
    fs.mkdirSync(path.join(userAgents, '.hidden-dir'), { recursive: true });
    fs.writeFileSync(path.join(userAgents, '.hidden-dir', 'x.md'), 'no frontmatter', 'utf8');
    fs.mkdirSync(path.join(userAgents, 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(userAgents, 'node_modules', 'pkg.md'), 'no frontmatter', 'utf8');

    fs.mkdirSync(path.join(userSkills, 'good-skill'), { recursive: true });
    fs.writeFileSync(
      path.join(userSkills, 'good-skill', 'SKILL.md'),
      '---\nname: good-skill\ndescription: "Valid skill description"\n---\nBody\n',
      'utf8',
    );
    fs.writeFileSync(path.join(userSkills, 'README.md'), 'top-level file ignored', 'utf8');
    fs.mkdirSync(path.join(userSkills, '_draft-skill'), { recursive: true });
    fs.mkdirSync(path.join(userSkills, '.dot-skill'), { recursive: true });

    // 项目层正常 agent 与 skill
    fs.writeFileSync(
      path.join(projAgents, 'proj-agent.md'),
      '---\nname: proj-agent\ndescription: project agent\n---\n',
      'utf8',
    );
    fs.mkdirSync(path.join(projSkills, 'proj-skill'), { recursive: true });
    fs.writeFileSync(
      path.join(projSkills, 'proj-skill', 'skill.md'),
      '---\nname: proj-skill\ndescription: lowercase skill file\n---\n',
      'utf8',
    );

    const snapBeforeUser = snapshotTree(path.join(inst.home, '.claude'));
    const snapBeforeProj = snapshotTree(inst.ws);
    inst.clearCliLogs();

    const r1 = await inst.api('GET', '/api/diagnostics/local');
    assert.equal(r1.status, 200, r1.text);
    assert.equal(r1.body?.ok, true);
    assert.equal(typeof r1.body?.scannedAt, 'number');
    assert.equal(r1.body?.configDir?.status, 'ok');
    assert.equal(r1.body?.configDir?.usingFallbackDefault, false);
    assert.deepEqual(r1.body?.configDir?.issues, []);
    assert.equal(r1.body?.configDir?.effectiveDir, '~/.claude');
    assert.deepEqual(r1.body?.broken, {
      total: 0,
      errorCount: 0,
      warningCount: 0,
      truncated: false,
      agents: [],
      skills: [],
      hooks: [],
    });

    // 零敏感 env 泄露
    for (const leaked of [SECRET_ENV_VAL, SECRET_SETTINGS_VAL, 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GITHUB_TOKEN']) {
      assert.equal(r1.text.includes(leaked), false, `响应绝不可泄露无关环境变量或值: ${leaked}`);
    }

    // 带中文空格 cwd 扫描用户层 + 项目层
    const r2 = await inst.api('GET', `/api/diagnostics/local?cwd=${encodeURIComponent(inst.ws)}`);
    assert.equal(r2.status, 200, r2.text);
    assert.equal(r2.body?.ok, true);
    assert.equal(r2.body?.broken?.total, 0, `合法配置不应误报: ${r2.text}`);

    // 纯本地只读：绝不改盘、绝不启 CLI
    assert.deepEqual(snapshotTree(path.join(inst.home, '.claude')), snapBeforeUser, '用户配置目录必须只读未变更');
    assert.deepEqual(snapshotTree(inst.ws), snapBeforeProj, '工作区必须只读未变更');
    assert.deepEqual(inst.readCliLogs(), [], '本地诊断绝不可启动外部 CLI 进程');
  } finally {
    await inst.stop();
  }
});

test('T02 [本地诊断·边界] CLAUDE_CONFIG_DIR 空串/合法路径/未展开~/~user/空白/相对路径/非字符串类型与rawValue脱敏截断', async () => {
  // 子场景 A：空串 process_env + settings_env null → ok
  const instA = await createIsolatedServer('t02a', {
    extraEnv: { CLAUDE_CONFIG_DIR: '' },
    initialSettings: { env: { CLAUDE_CONFIG_DIR: null } },
  });
  try {
    const r = await instA.api('GET', '/api/diagnostics/local');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body?.configDir?.status, 'ok');
    assert.equal(r.body?.configDir?.usingFallbackDefault, false);
    assert.deepEqual(r.body?.configDir?.issues, []);
  } finally {
    await instA.stop();
  }

  // 子场景 B：进程环境设置为合法绝对路径 → 扫描该自定义目录而非默认 ~/.claude
  const customCfgTmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r321-t02-custom-')));
  const customDir = path.join(customCfgTmp, 'custom-claude-cfg');
  fs.mkdirSync(path.join(customDir, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(customDir, 'agents', 'from-custom.md'), 'no frontmatter', 'utf8');
  const instB = await createIsolatedServer('t02b', {
    extraEnv: { CLAUDE_CONFIG_DIR: customDir },
  });
  try {
    fs.mkdirSync(path.join(instB.home, '.claude', 'agents'), { recursive: true });
    fs.writeFileSync(path.join(instB.home, '.claude', 'agents', 'from-default.md'), 'no frontmatter', 'utf8');
    const rv = await instB.api('GET', '/api/diagnostics/local');
    assert.equal(rv.status, 200, rv.text);
    assert.equal(rv.body?.configDir?.status, 'ok');
    assert.equal(rv.body?.configDir?.usingFallbackDefault, false);
    assert.deepEqual(rv.body?.configDir?.issues, []);
    const paths = (rv.body?.broken?.agents || []).map((a) => a.displayPath);
    assert.ok(paths.some((p) => p.includes('from-custom.md')), `应扫描自定义 CLAUDE_CONFIG_DIR: ${JSON.stringify(paths)}`);
    assert.ok(!paths.some((p) => p.includes('from-default.md')), `不应扫描默认目录: ${JSON.stringify(paths)}`);
  } finally {
    await instB.stop();
    fs.rmSync(customCfgTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // 子场景 C：process_env 为带首尾空白的未展开 ~ → UNEXPANDED_TILDE (error) + usingFallbackDefault: true + 回落默认目录
  // 同时 settings.json 与 settings.local.json 验证各种 settings_env 异常
  const instC = await createIsolatedServer('t02c', {
    extraEnv: { CLAUDE_CONFIG_DIR: '  ~/my-claude  ' },
    initialSettings: { env: { CLAUDE_CONFIG_DIR: '~otheruser/cfg' } },
  });
  try {
    fs.mkdirSync(path.join(instC.home, '.claude', 'agents'), { recursive: true });
    fs.writeFileSync(path.join(instC.home, '.claude', 'agents', 'fallback-probe.md'), 'no frontmatter', 'utf8');
    // settings.local.json 测非字符串类型
    fs.writeFileSync(
      path.join(instC.home, '.claude', 'settings.local.json'),
      JSON.stringify({ env: { CLAUDE_CONFIG_DIR: 12345 } }),
      'utf8',
    );
    const rc = await instC.api('GET', '/api/diagnostics/local');
    assert.equal(rc.status, 200, rc.text);
    assert.equal(rc.body?.configDir?.status, 'error');
    assert.equal(rc.body?.configDir?.usingFallbackDefault, true);
    const issues = rc.body?.configDir?.issues || [];
    const envIssue = issues.find((x) => x.source === 'process_env');
    assert.ok(envIssue, `应包含 process_env 问题: ${JSON.stringify(issues)}`);
    assert.equal(envIssue.code, 'UNEXPANDED_TILDE');
    assert.equal(envIssue.severity, 'error');
    assert.equal(envIssue.suggestedPath, path.join(instC.home, 'my-claude'));

    const tildeUser = issues.find((x) => x.source === 'settings_env' && x.code === 'UNEXPANDED_TILDE_USER');
    assert.ok(tildeUser, `应检出 ~otheruser: ${JSON.stringify(issues)}`);
    assert.equal(tildeUser.severity, 'error');
    assert.equal(tildeUser.suggestedPath, null);

    const badType = issues.find((x) => x.source === 'settings_env' && x.code === 'INVALID_CONFIG_DIR_TYPE');
    assert.ok(badType, `应检出非字符串类型: ${JSON.stringify(issues)}`);
    assert.equal(badType.severity, 'error');
    assert.equal(badType.suggestedPath, null);

    assert.ok(
      (rc.body?.broken?.agents || []).some((a) => a.displayPath.includes('fallback-probe.md')),
      '非法 process_env 时本地扫描须回落默认 ~/.claude 目录',
    );

    // 动态修改 settings.json 验证纯空白、首尾空格包裹合法绝对路径、相对路径、控制符与 >256 截断
    const absTarget = path.join(instC.home, 'trimmed-abs');
    fs.writeFileSync(
      instC.settingsPath,
      JSON.stringify({ env: { CLAUDE_CONFIG_DIR: '   ' } }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(instC.home, '.claude', 'settings.local.json'),
      JSON.stringify({ env: { CLAUDE_CONFIG_DIR: `  ${absTarget}  ` } }),
      'utf8',
    );
    const rc2 = await instC.api('GET', '/api/diagnostics/local');
    assert.equal(rc2.status, 200, rc2.text);
    const wsOnly = rc2.body.configDir.issues.find((x) => x.source === 'settings_env' && x.code === 'WHITESPACE_CONFIG_DIR' && x.severity === 'warning');
    assert.ok(wsOnly && wsOnly.suggestedPath === null, `纯空白应为 warning + suggestedPath:null: ${JSON.stringify(rc2.body.configDir.issues)}`);
    const wsWrap = rc2.body.configDir.issues.find((x) => x.source === 'settings_env' && x.code === 'WHITESPACE_CONFIG_DIR' && x.severity === 'error');
    assert.ok(wsWrap && wsWrap.suggestedPath === absTarget, `首尾空白合法绝对路径应为 error 并给出 suggestedPath: ${JSON.stringify(rc2.body.configDir.issues)}`);

    // 相对路径 + 超长含控制符与双向字符 rawValue 脱敏截断
    const noisyRel = `./rel/\u202e\x07${'a'.repeat(320)}`;
    fs.writeFileSync(instC.settingsPath, JSON.stringify({ env: { CLAUDE_CONFIG_DIR: noisyRel } }), 'utf8');
    fs.unlinkSync(path.join(instC.home, '.claude', 'settings.local.json'));
    const rc3 = await instC.api('GET', '/api/diagnostics/local');
    assert.equal(rc3.status, 200, rc3.text);
    const relIssue = rc3.body.configDir.issues.find((x) => x.source === 'settings_env' && x.code === 'RELATIVE_CONFIG_DIR');
    assert.ok(relIssue, `应检出 RELATIVE_CONFIG_DIR: ${JSON.stringify(rc3.body.configDir.issues)}`);
    assert.equal(relIssue.severity, 'warning');
    assert.equal(relIssue.suggestedPath, null);
    assert.ok(relIssue.rawValue.length <= 256, `rawValue 必须截断至 <=256 字符，实际=${relIssue.rawValue.length}`);
    assert.equal(/[\x00-\x1f\x7f\u202e]/.test(relIssue.rawValue), false, `rawValue 必须清除控制符与双向符: ${JSON.stringify(relIssue.rawValue)}`);
  } finally {
    await instC.stop();
  }
});

test('T03 [本地诊断·损坏清单与错误门禁] Agents/Skills/Hooks全错误码、不回显敏感hook内容、cwd门禁400/403/404', async () => {
  const HOOK_SECRET = 'TOP_SECRET_HOOK_COMMAND_TOKEN_T03';
  const inst = await createIsolatedServer('t03', {
    initialSettings: {
      hooks: {
        FakeUnknownEvent: [
          { matcher: '*', hooks: [{ type: 'command', command: `echo ${HOOK_SECRET}` }] },
        ],
        PreToolUse: [
          { matcher: '[invalid-regex', hooks: [{ type: 'command', command: `echo ${HOOK_SECRET}` }] },
          { matcher: 'a'.repeat(520), hooks: [{ type: 'command', command: 'echo ok' }] },
          { matcher: 123, hooks: [{ type: 'command', command: 'echo ok' }] },
          { matcher: '*', hooks: [] },
          {
            matcher: '*',
            hooks: [
              'not-an-object',
              { type: 'bogus' },
              { type: 'command', command: '   ' },
              { type: 'prompt', prompt: '' },
              { type: 'http', url: 'ftp://bad.example.com', headers: { Authorization: `Bearer ${HOOK_SECRET}` } },
              { type: 'mcp_tool', server: 'demo', tool: '' },
              { type: 'command', command: `echo ${HOOK_SECRET}`, timeout: 0 },
              { type: 'agent', prompt: `secret ${HOOK_SECRET}`, timeout: '10' },
            ],
          },
        ],
      },
    },
  });

  try {
    // settings.local.json 放损坏 JSON；项目层放 hooks: null
    fs.writeFileSync(path.join(inst.home, '.claude', 'settings.local.json'), '{not-valid-json', 'utf8');
    fs.mkdirSync(path.join(inst.ws, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(inst.ws, '.claude', 'settings.json'), JSON.stringify({ hooks: null }), 'utf8');

    // Agents 各类损坏
    const uAgents = path.join(inst.home, '.claude', 'agents');
    fs.mkdirSync(uAgents, { recursive: true });
    fs.writeFileSync(path.join(uAgents, '01-no-fm.md'), '# just body\n', 'utf8');
    fs.writeFileSync(path.join(uAgents, '02-unclosed.md'), '---\nname: a\ndescription: b\n', 'utf8');
    fs.writeFileSync(path.join(uAgents, '03-bad-yaml.md'), '---\nname: "unterminated\ndescription: ok\n---\n', 'utf8');
    fs.writeFileSync(path.join(uAgents, '04-empty-desc.md'), '---\nname: a\ndescription: ""\n---\n', 'utf8');
    fs.writeFileSync(path.join(uAgents, '05-nested-only.md'), '---\nmeta:\n  name: nested\n  description: nested\n---\n', 'utf8');
    fs.writeFileSync(path.join(uAgents, '06-bad-name.md'), '---\nname: bad/name\ndescription: ok\n---\n', 'utf8');
    fs.writeFileSync(path.join(uAgents, '07-ws-name.md'), '---\nname: Code Reviewer\ndescription: ok\n---\n', 'utf8');
    fs.writeFileSync(path.join(uAgents, '08-bad.json'), '{broken', 'utf8');
    fs.writeFileSync(path.join(uAgents, '09-too-large.md'), '---\nname: big\ndescription: ok\n---\n' + 'x'.repeat(260 * 1024), 'utf8');
    fs.writeFileSync(path.join(uAgents, '10-nul.md'), Buffer.from('---\nname: nul\ndescription: ok\n---\n\x00bad'));

    // Skills 各类损坏
    const uSkills = path.join(inst.home, '.claude', 'skills');
    fs.mkdirSync(path.join(uSkills, 'missing-md'), { recursive: true });
    fs.mkdirSync(path.join(uSkills, 'bad-fm'), { recursive: true });
    fs.writeFileSync(path.join(uSkills, 'bad-fm', 'SKILL.md'), 'plain text without frontmatter', 'utf8');
    fs.mkdirSync(path.join(uSkills, 'missing-field'), { recursive: true });
    fs.writeFileSync(path.join(uSkills, 'missing-field', 'SKILL.md'), '---\nname: only-name\n---\n', 'utf8');
    fs.mkdirSync(path.join(uSkills, 'dir-as-skillmd', 'SKILL.md'), { recursive: true });

    const snapBefore = snapshotTree(path.join(inst.home, '.claude'));
    const r = await inst.api('GET', `/api/diagnostics/local?cwd=${encodeURIComponent(inst.ws)}`);
    assert.equal(r.status, 200, r.text);
    const { agents, skills, hooks, total, errorCount, warningCount } = r.body.broken;

    assert.equal(total, agents.length + skills.length + hooks.length);
    assert.equal(total, errorCount + warningCount);
    assert.equal(r.text.includes(HOOK_SECRET), false, 'Hook 异常项绝不可回显 command/prompt/headers 敏感内容');

    const agentByFile = (fn) => agents.find((a) => a.displayPath.endsWith(`/${fn}`) || a.displayPath.endsWith(`\\${fn}`));
    assert.equal(agentByFile('01-no-fm.md')?.reasonCode, 'MISSING_FRONTMATTER');
    assert.equal(agentByFile('02-unclosed.md')?.reasonCode, 'UNCLOSED_FRONTMATTER');
    assert.equal(agentByFile('03-bad-yaml.md')?.reasonCode, 'INVALID_FRONTMATTER_YAML');
    assert.equal(agentByFile('04-empty-desc.md')?.reasonCode, 'MISSING_REQUIRED_FIELD');
    assert.equal(agentByFile('05-nested-only.md')?.reasonCode, 'MISSING_REQUIRED_FIELD');
    assert.equal(agentByFile('06-bad-name.md')?.reasonCode, 'INVALID_NAME');
    assert.equal(agentByFile('06-bad-name.md')?.severity, 'error');
    assert.equal(agentByFile('07-ws-name.md')?.reasonCode, 'AGENT_NAME_WHITESPACE');
    assert.equal(agentByFile('07-ws-name.md')?.severity, 'warning');
    assert.equal(agentByFile('08-bad.json')?.reasonCode, 'INVALID_JSON');
    assert.equal(agentByFile('09-too-large.md')?.reasonCode, 'FILE_TOO_LARGE');
    assert.equal(agentByFile('10-nul.md')?.reasonCode, 'INVALID_ENCODING');
    assert.ok(agentByFile('01-no-fm.md')?.displayPath.startsWith('~'), 'displayPath 应将用户家目录脱敏为 ~');

    const skillCodes = new Set(skills.map((s) => `${s.reasonCode}:${s.severity}`));
    assert.ok(skillCodes.has('MISSING_SKILL_MD:warning'), `应含 MISSING_SKILL_MD(warning): ${JSON.stringify(skills)}`);
    assert.ok(skillCodes.has('MISSING_FRONTMATTER:error') || skills.some((s) => s.reasonCode === 'MISSING_FRONTMATTER'), JSON.stringify(skills));
    assert.ok(skills.some((s) => s.reasonCode === 'MISSING_REQUIRED_FIELD'), JSON.stringify(skills));
    assert.ok(skills.some((s) => s.reasonCode === 'UNREADABLE'), JSON.stringify(skills));

    const hookCodes = new Set(hooks.map((h) => h.reasonCode));
    for (const code of [
      'INVALID_JSON',
      'INVALID_HOOKS_CONTAINER',
      'UNKNOWN_HOOK_EVENT',
      'INVALID_HOOK_GROUP',
      'INVALID_MATCHER_REGEX',
      'INVALID_HOOK_ENTRY',
      'INVALID_HOOK_TYPE',
      'EMPTY_HOOK_COMMAND',
      'EMPTY_HOOK_PROMPT',
      'INVALID_HOOK_URL',
      'INVALID_HOOK_MCP_TOOL',
      'INVALID_HOOK_TIMEOUT',
    ]) {
      assert.ok(hookCodes.has(code), `hooks 应检出 ${code}，实际: ${JSON.stringify([...hookCodes])}`);
    }
    assert.ok(hooks.some((h) => h.scope === 'project' && h.reasonCode === 'INVALID_HOOKS_CONTAINER'), '项目层 hooks:null 应标 scope:project');

    // cwd 门禁校验
    const badEmpty = await inst.api('GET', '/api/diagnostics/local?cwd=');
    assert.equal(badEmpty.status, 400, badEmpty.text);
    assert.ok(badEmpty.body?.code && badEmpty.body?.error);

    const badRel = await inst.api('GET', '/api/diagnostics/local?cwd=./relative-path');
    assert.equal(badRel.status, 400, badRel.text);
    assert.ok(badRel.body?.code);

    const badNotFound = await inst.api('GET', `/api/diagnostics/local?cwd=${encodeURIComponent(path.join(inst.home, 'does-not-exist-dir'))}`);
    assert.equal(badNotFound.status, 404, badNotFound.text);
    assert.ok(badNotFound.body?.code);

    const rootDir = IS_WIN ? 'C:\\' : '/';
    const badRoot = await inst.api('GET', `/api/diagnostics/local?cwd=${encodeURIComponent(rootDir)}`);
    assert.equal(badRoot.status, 403, badRoot.text);
    assert.ok(badRoot.body?.code);

    // 扫描不改任何用户文件
    assert.deepEqual(snapshotTree(path.join(inst.home, '.claude')), snapBefore);
  } finally {
    await inst.stop();
  }
});

test('T04 [本地诊断·安全反向] 符号链越界SYMLINK_OUTSIDE_ROOT/断链BROKEN_SYMLINK/自环防护与项目.claude越界非目录保护', async () => {
  const inst = await createIsolatedServer('t04');
  try {
    const outsideDir = path.join(inst.tmp, 'outside-secret-zone');
    const outsideFile = path.join(outsideDir, 'secret-agent.md');
    const OUTSIDE_SENTINEL = 'OUTSIDE_SECRET_CONTENT_DO_NOT_READ_T04';
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(outsideFile, OUTSIDE_SENTINEL, 'utf8');

    const uAgents = path.join(inst.home, '.claude', 'agents');
    const uSkills = path.join(inst.home, '.claude', 'skills');
    fs.mkdirSync(uAgents, { recursive: true });
    fs.mkdirSync(uSkills, { recursive: true });

    const canSymlink = trySymlink(outsideFile, path.join(uAgents, 'escape.md'), 'file');
    if (canSymlink) {
      trySymlink(path.join(inst.tmp, 'missing-target.md'), path.join(uAgents, 'broken.md'), 'file');
      trySymlink(outsideDir, path.join(uAgents, 'escape-dir'), 'dir');
      trySymlink(uAgents, path.join(uAgents, 'loop-self'), 'dir');

      trySymlink(outsideDir, path.join(uSkills, 'escape-skill'), 'dir');
      trySymlink(path.join(inst.tmp, 'missing-skill-dir'), path.join(uSkills, 'broken-skill'), 'dir');
      fs.mkdirSync(path.join(uSkills, 'inner-escape'), { recursive: true });
      trySymlink(outsideFile, path.join(uSkills, 'inner-escape', 'SKILL.md'), 'file');
    }

    // 项目层三个工作区：.claude 为断链、为越界软链、为普通文件
    const wsFileClaude = path.join(inst.home, 'ws', 'proj-file-claude');
    fs.mkdirSync(wsFileClaude, { recursive: true });
    fs.writeFileSync(path.join(wsFileClaude, '.claude'), 'i am a regular file', 'utf8');

    const rFile = await inst.api('GET', `/api/diagnostics/local?cwd=${encodeURIComponent(wsFileClaude)}`);
    assert.equal(rFile.status, 200, rFile.text);
    const projFileHook = (rFile.body?.broken?.hooks || []).find((h) => h.scope === 'project');
    assert.equal(projFileHook?.reasonCode, 'UNREADABLE', `普通文件 .claude 应归入 broken.hooks 报 UNREADABLE: ${rFile.text}`);

    if (canSymlink) {
      const aCodes = (rFile.body?.broken?.agents || []).map((x) => x.reasonCode);
      assert.ok(aCodes.includes('SYMLINK_OUTSIDE_ROOT'), `agents 应检出越界软链: ${JSON.stringify(rFile.body.broken.agents)}`);
      assert.ok(aCodes.includes('BROKEN_SYMLINK'), `agents 应检出断链: ${JSON.stringify(rFile.body.broken.agents)}`);

      const sCodes = (rFile.body?.broken?.skills || []).map((x) => x.reasonCode);
      assert.ok(sCodes.includes('SYMLINK_OUTSIDE_ROOT'), `skills 应检出越界软链: ${JSON.stringify(rFile.body.broken.skills)}`);
      assert.ok(sCodes.includes('BROKEN_SYMLINK'), `skills 应检出断链: ${JSON.stringify(rFile.body.broken.skills)}`);

      // 绝不泄露外部路径与外部内容
      assert.equal(rFile.text.includes('outside-secret-zone'), false, '绝不可泄露越界软链目标真实路径');
      assert.equal(rFile.text.includes(OUTSIDE_SENTINEL), false, '绝不可读取或泄露越界目标内容');

      // 项目层 .claude 断链
      const wsBroken = path.join(inst.home, 'ws', 'proj-broken-claude');
      fs.mkdirSync(wsBroken, { recursive: true });
      trySymlink(path.join(inst.tmp, 'nowhere-claude-dir'), path.join(wsBroken, '.claude'), 'dir');
      const rBroken = await inst.api('GET', `/api/diagnostics/local?cwd=${encodeURIComponent(wsBroken)}`);
      assert.equal(rBroken.status, 200, rBroken.text);
      const pBroken = (rBroken.body?.broken?.hooks || []).filter((h) => h.scope === 'project');
      assert.equal(pBroken.length, 1);
      assert.equal(pBroken[0].reasonCode, 'BROKEN_SYMLINK');

      // 项目层 .claude 指向工作区外
      const wsEsc = path.join(inst.home, 'ws', 'proj-esc-claude');
      fs.mkdirSync(wsEsc, { recursive: true });
      trySymlink(outsideDir, path.join(wsEsc, '.claude'), 'dir');
      const rEsc = await inst.api('GET', `/api/diagnostics/local?cwd=${encodeURIComponent(wsEsc)}`);
      assert.equal(rEsc.status, 200, rEsc.text);
      const pEsc = (rEsc.body?.broken?.hooks || []).filter((h) => h.scope === 'project');
      assert.equal(pEsc.length, 1);
      assert.equal(pEsc[0].reasonCode, 'SYMLINK_OUTSIDE_ROOT');
      assert.equal(rEsc.text.includes('outside-secret-zone'), false, '项目 .claude 越界绝不可泄露目标真实路径');
    }
  } finally {
    await inst.stop();
  }
});

test('T05 [本地诊断·边界] Agents / Skills / Hooks 超 500 扫描上限安全截断并标记 broken.truncated=true', async () => {
  // 1) agents > 500
  const instA = await createIsolatedServer('t05a');
  try {
    const dir = path.join(instA.home, '.claude', 'agents');
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 512; i += 1) {
      fs.writeFileSync(path.join(dir, `a-${String(i).padStart(4, '0')}.md`), '---\nname: a\ndescription: ok\n---\n', 'utf8');
    }
    const r = await instA.api('GET', '/api/diagnostics/local');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body?.broken?.truncated, true, `超过 500 个 agents 必须置 truncated: true: ${r.text}`);
  } finally {
    await instA.stop();
  }

  // 2) skills > 500
  const instS = await createIsolatedServer('t05s');
  try {
    const dir = path.join(instS.home, '.claude', 'skills');
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 510; i += 1) {
      const sd = path.join(dir, `s-${String(i).padStart(4, '0')}`);
      fs.mkdirSync(sd);
      fs.writeFileSync(path.join(sd, 'SKILL.md'), '---\nname: s\ndescription: ok\n---\n', 'utf8');
    }
    const r = await instS.api('GET', '/api/diagnostics/local');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body?.broken?.truncated, true, `超过 500 个 skills 必须置 truncated: true: ${r.text}`);
  } finally {
    await instS.stop();
  }

  // 3) hooks > 500 检查单元
  const manyHooks = Array.from({ length: 515 }, (_, i) => ({ type: 'command', command: `echo ${i}` }));
  const instH = await createIsolatedServer('t05h', {
    initialSettings: { hooks: { PreToolUse: [{ matcher: '*', hooks: manyHooks }] } },
  });
  try {
    const r = await instH.api('GET', '/api/diagnostics/local');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body?.broken?.truncated, true, `超过 500 hooks 检查单元必须置 truncated: true: ${r.text}`);
  } finally {
    await instH.stop();
  }
});

// ============================================================================
// 二、POST /api/diagnostics/doctor CLI 健康与连通性诊断（T06–T10）
// ============================================================================

test('T06 [doctor·主路径] 无cwd私有空目录运行与清理、已信任中文空格cwd、6种连通性状态含小数秒、非零带报告与env-check零回归', async () => {
  const inst = await createIsolatedServer('t06', {
    workspaceName: '信任 项目 T06',
    trustDefaultWs: true,
    doctorConfig: {
      mode: 'raw',
      stdout: makeStandardDoctorReport({
        connectivityLine: 'API (127.0.0.1): answered HTTP 200 in 1 ms',
        invalidSettings: ['~/.claude/settings.json: Unexpected key foo'],
        ruleWarnings: ['Deprecated rule syntax'],
        warnings: ['Large CLAUDE.md'],
      }),
      stderr: '',
      exitCode: 0,
    },
  });

  try {
    // 1) 无 cwd：在私有空临时目录运行并自动清理
    const r1 = await inst.api('POST', '/api/diagnostics/doctor', {});
    assert.equal(r1.status, 200, r1.text);
    assert.equal(r1.body?.ok, true);
    assert.equal(r1.body?.exitCode, 0);
    assert.equal(r1.body?.truncated, false);
    assert.equal(r1.body?.configDirSanitized, false);
    assert.equal(r1.body?.stderrSummary, null);
    assert.equal(typeof r1.body?.durationMs, 'number');
    assert.equal(r1.body?.connectivity?.status, 'ok');
    assert.equal(r1.body?.connectivity?.httpStatus, 200);
    assert.equal(r1.body?.connectivity?.latencyMs, 1);
    assert.equal(r1.body?.connectivity?.host, '127.0.0.1');
    assert.ok(r1.body?.summary && typeof r1.body.summary === 'object');
    assert.ok(Array.isArray(r1.body?.invalidSettings) && r1.body.invalidSettings.length >= 1);
    assert.ok(Array.isArray(r1.body?.ruleWarnings) && r1.body.ruleWarnings.length >= 1);
    assert.ok(Array.isArray(r1.body?.warnings) && r1.body.warnings.length >= 1);

    const log1 = inst.readCliLogs().filter((x) => x.kind === 'doctor').at(-1);
    assert.ok(log1, '假 CLI 应收到 doctor 调用');
    assert.notEqual(log1.cwdReal, fs.realpathSync(inst.ws), '无 cwd 时不应在工作区运行');
    assert.notEqual(log1.cwdReal, fs.realpathSync(inst.home), '无 cwd 时不应直接在 HOME 运行');
    assert.equal(fs.existsSync(log1.cwdReal), false, `私有空临时目录运行完须立即清理: ${log1.cwdReal}`);

    // 2) 已信任中文空格 cwd
    const rWs = await inst.api('POST', '/api/diagnostics/doctor', { cwd: inst.ws });
    assert.equal(rWs.status, 200, rWs.text);
    const logWs = inst.readCliLogs().filter((x) => x.kind === 'doctor').at(-1);
    assert.equal(logWs.cwdReal, fs.realpathSync(inst.ws), '带已信任 cwd 时应在目标工作区运行');

    // 3) 连通性状态映射全覆盖（含小数秒 1.2 s -> 1200）
    const connCases = [
      { line: 'API (api.anthropic.com): answered HTTP 200 in 1.2 s', status: 'ok', httpStatus: 200, latencyMs: 1200 },
      { line: 'API (api.anthropic.com): answered HTTP 401 in 35 ms', status: 'http_error', httpStatus: 401, latencyMs: 35 },
      { line: 'API (api.anthropic.com): no answer in 5.0 s', status: 'timeout' },
      { line: 'API (api.anthropic.com): ECONNREFUSED 127.0.0.1:443', status: 'unreachable' },
      { line: 'API (api.anthropic.com): not tested (offline mode)', status: 'not_tested' },
      { line: 'API (api.anthropic.com): custom weird diagnostic phrase', status: 'unknown' },
    ];
    for (const tc of connCases) {
      inst.setDoctorConfig({
        mode: 'raw',
        stdout: makeStandardDoctorReport({ connectivityLine: tc.line }),
        exitCode: 0,
      });
      const rc = await inst.api('POST', '/api/diagnostics/doctor', {});
      assert.equal(rc.status, 200, `${tc.line}: ${rc.text}`);
      assert.equal(rc.body?.connectivity?.status, tc.status, `连通性状态映射错误 (${tc.line}): ${JSON.stringify(rc.body?.connectivity)}`);
      if (tc.httpStatus !== undefined) assert.equal(rc.body.connectivity.httpStatus, tc.httpStatus);
      if (tc.latencyMs !== undefined) assert.equal(rc.body.connectivity.latencyMs, tc.latencyMs);
      assert.ok(Array.isArray(rc.body?.connectivity?.lines) && rc.body.connectivity.lines.length >= 1);
    }

    // 4) 非零退出码但含完整报告 + 超长 stderr → 仍返 200，透传 exitCode 与截断 stderrSummary(<=1024)
    inst.setDoctorConfig({
      mode: 'raw',
      stdout: makeStandardDoctorReport({ warnings: ['minor issue'] }),
      stderr: 'WARN_STDERR_' + 'z'.repeat(1500),
      exitCode: 1,
    });
    const rNonZero = await inst.api('POST', '/api/diagnostics/doctor', {});
    assert.equal(rNonZero.status, 200, rNonZero.text);
    assert.equal(rNonZero.body?.ok, true);
    assert.equal(rNonZero.body?.exitCode, 1);
    assert.equal(typeof rNonZero.body?.stderrSummary, 'string');
    assert.ok(rNonZero.body.stderrSummary.length > 0 && rNonZero.body.stderrSummary.length <= 1024);

    // 5) 既有 GET /api/env-check 零回归
    const envCheck = await inst.api('GET', '/api/env-check');
    assert.equal(envCheck.status, 200, envCheck.text);
    assert.ok(envCheck.body && typeof envCheck.body === 'object');
  } finally {
    await inst.stop();
  }
});

test('T07 [doctor·安全与门禁] cwd校验(400/403/404)、未信任403、非法CLAUDE_CONFIG_DIR带cwd返409防~污染、无cwd剔除标configDirSanitized', async () => {
  // 实例 A：正常环境测请求体与 cwd 门禁 + 空串 CLAUDE_CONFIG_DIR
  const instA = await createIsolatedServer('t07a', {
    trustDefaultWs: false,
    extraEnv: { CLAUDE_CONFIG_DIR: '' },
    doctorConfig: { mode: 'raw', stdout: makeStandardDoctorReport(), exitCode: 0 },
  });
  try {
    const badBody = await instA.api('POST', '/api/diagnostics/doctor', null, { rawBody: '["not-obj"]' });
    assert.equal(badBody.status, 400, badBody.text);
    assert.equal(badBody.body?.code, 'INVALID_INPUT');

    for (const badCwd of ['', '   ', './relative', 123]) {
      const r = await instA.api('POST', '/api/diagnostics/doctor', { cwd: badCwd });
      assert.equal(r.status, 400, `cwd=${JSON.stringify(badCwd)}: ${r.text}`);
      assert.equal(r.body?.code, 'INVALID_CWD');
    }

    const r404 = await instA.api('POST', '/api/diagnostics/doctor', { cwd: path.join(instA.home, 'missing-ws') });
    assert.equal(r404.status, 404, r404.text);
    assert.equal(r404.body?.code, 'WORKSPACE_NOT_FOUND');

    const r403Forbid = await instA.api('POST', '/api/diagnostics/doctor', { cwd: IS_WIN ? 'C:\\' : '/' });
    assert.equal(r403Forbid.status, 403, r403Forbid.text);
    assert.equal(r403Forbid.body?.code, 'FORBIDDEN_WORKSPACE');

    // 未信任工作区 → 403 UNTRUSTED_WORKSPACE，绝不启动 doctor
    instA.clearCliLogs();
    const rUntrusted = await instA.api('POST', '/api/diagnostics/doctor', { cwd: instA.ws });
    assert.equal(rUntrusted.status, 403, rUntrusted.text);
    assert.equal(rUntrusted.body?.code, 'UNTRUSTED_WORKSPACE');
    assert.equal(instA.readCliLogs().filter((x) => x.kind === 'doctor').length, 0, '未信任工作区绝不可启动 claude doctor');

    // 空串 CLAUDE_CONFIG_DIR 无 cwd：删除子进程 env 中的 CLAUDE_CONFIG_DIR 且 configDirSanitized=false
    const rEmpty = await instA.api('POST', '/api/diagnostics/doctor', {});
    assert.equal(rEmpty.status, 200, rEmpty.text);
    assert.equal(rEmpty.body?.configDirSanitized, false);
    const logEmpty = instA.readCliLogs().filter((x) => x.kind === 'doctor').at(-1);
    assert.equal(logEmpty?.hasClaudeConfigDir, false, '空串 CLAUDE_CONFIG_DIR 应从子进程环境删除');
  } finally {
    await instA.stop();
  }

  // 实例 B：非法进程环境 CLAUDE_CONFIG_DIR="~/evil-tilde"
  const instB = await createIsolatedServer('t07b', {
    trustDefaultWs: true,
    extraEnv: { CLAUDE_CONFIG_DIR: '~/evil-tilde' },
    doctorConfig: { mode: 'raw', stdout: makeStandardDoctorReport(), exitCode: 0 },
  });
  try {
    instB.clearCliLogs();
    // 带已信任 cwd → 409 UNSAFE_CLAUDE_CONFIG_DIR，绝不启 CLI，工作区绝不出现字面 ~ 目录
    const r409 = await instB.api('POST', '/api/diagnostics/doctor', { cwd: instB.ws });
    assert.equal(r409.status, 409, r409.text);
    assert.equal(r409.body?.code, 'UNSAFE_CLAUDE_CONFIG_DIR');
    assert.ok(Array.isArray(r409.body?.issues) && r409.body.issues.length >= 1);
    assert.equal(instB.readCliLogs().filter((x) => x.kind === 'doctor').length, 0);
    assert.equal(fs.existsSync(path.join(instB.ws, '~')), false, '工作区内绝不可生成字面 ~ 目录');

    // 不带 cwd → 200，剔除非法 env 且 configDirSanitized: true
    const rNoCwd = await instB.api('POST', '/api/diagnostics/doctor', {});
    assert.equal(rNoCwd.status, 200, rNoCwd.text);
    assert.equal(rNoCwd.body?.configDirSanitized, true);
    const logNoCwd = instB.readCliLogs().filter((x) => x.kind === 'doctor').at(-1);
    assert.equal(logNoCwd?.hasClaudeConfigDir, false, '非空非法 CLAUDE_CONFIG_DIR 必须从子进程环境剔除');
  } finally {
    await instB.stop();
  }

  // 实例 C：仅 settings.json 内存在非法 CLAUDE_CONFIG_DIR，带已信任 cwd 同样返 409
  const instC = await createIsolatedServer('t07c', {
    trustDefaultWs: true,
    initialSettings: { env: { CLAUDE_CONFIG_DIR: './rel-from-settings' } },
    doctorConfig: { mode: 'raw', stdout: makeStandardDoctorReport(), exitCode: 0 },
  });
  try {
    const r409s = await instC.api('POST', '/api/diagnostics/doctor', { cwd: instC.ws });
    assert.equal(r409s.status, 409, r409s.text);
    assert.equal(r409s.body?.code, 'UNSAFE_CLAUDE_CONFIG_DIR');
    assert.equal(instC.readCliLogs().filter((x) => x.kind === 'doctor').length, 0);
  } finally {
    await instC.stop();
  }
});

test('T08 [doctor·脱敏与截断] 剥除ANSI与双向符、脱敏全类型凭据与环境变量、超256KB按UTF-8字符边界安全截断', async () => {
  const secretFragments = [
    'sk-ant-api03-SECRET_T08_AAA',
    'BearerSecretTokenT08',
    'LowerBearerSecretT08',
    'dXNlcjpwYXNzVDA4',
    'PlainApiKeyT08',
    'JsonApiKeyT08',
    'SuperPassT08',
    'QueryKeyT08',
    'QueryTokenT08',
    'QuerySecretT08',
    'ghp_1234567890abcdef1234567890abcdef1234',
    'github_pat_11ABCDEF1234567890_SecretT08',
    'AIzaSyDummyKey12345678901234567890123',
    'AKIAIOSFODNN7EXAMP08',
    'EnvAnthropicSecretT08',
    'JsonOpenAiSecretT08',
    'EnvGhTokenSecretT08',
  ];
  const dirtyReport = makeStandardDoctorReport({
    warnings: [
      '\x1b[31mRed ANSI\x1b[0m \u202ebidi sk-ant-api03-SECRET_T08_AAA',
      'Authorization: Bearer BearerSecretTokenT08 and bearer LowerBearerSecretT08 and Basic dXNlcjpwYXNzVDA4',
      'x-api-key: PlainApiKeyT08 {"x-api-key": "JsonApiKeyT08"}',
      'https://alice:SuperPassT08@example.com/v1?api_key=QueryKeyT08&token=QueryTokenT08&secret=QuerySecretT08',
      'ghp_1234567890abcdef1234567890abcdef1234 github_pat_11ABCDEF1234567890_SecretT08 AIzaSyDummyKey12345678901234567890123 AKIAIOSFODNN7EXAMP08',
      'ANTHROPIC_API_KEY=EnvAnthropicSecretT08 {"OPENAI_API_KEY": "JsonOpenAiSecretT08"} GITHUB_TOKEN=EnvGhTokenSecretT08',
    ],
  });

  const inst = await createIsolatedServer('t08', {
    doctorConfig: {
      mode: 'raw',
      stdout: dirtyReport,
      stderr: '\x1b[33mstderr\x1b[0m Bearer BearerSecretTokenT08 \u202e',
      exitCode: 0,
    },
  });

  try {
    const r1 = await inst.api('POST', '/api/diagnostics/doctor', {});
    assert.equal(r1.status, 200, r1.text);
    const fullText = JSON.stringify(r1.body);
    assert.equal(/\x1b\[[0-9;]*[A-Za-z]/.test(r1.body.rawOutput || ''), false, 'rawOutput 不得残留 ANSI 转义');
    assert.equal(/[\u202a-\u202e\u2066-\u2069]/.test(fullText), false, '响应不得残留双向控制字符');
    for (const s of secretFragments) {
      assert.equal(fullText.includes(s), false, `响应绝不可泄露敏感明文片段: ${s}`);
    }

    // 超 256 KB（含 3 字节中文字符）硬上限截断
    const bigStdout = makeStandardDoctorReport() + '中文日志行-'.repeat(25_000);
    assert.ok(Buffer.byteLength(bigStdout, 'utf8') > 300_000);
    inst.setDoctorConfig({ mode: 'raw', stdout: bigStdout, exitCode: 0 });
    const r2 = await inst.api('POST', '/api/diagnostics/doctor', {});
    assert.equal(r2.status, 200, r2.text);
    assert.equal(r2.body?.truncated, true);
    const bytes = Buffer.byteLength(r2.body.rawOutput || '', 'utf8');
    assert.ok(bytes > 0 && bytes <= 262_144, `rawOutput UTF-8 字节数须 <= 262144，实际=${bytes}`);
    assert.equal((r2.body.rawOutput || '').includes('\uFFFD'), false, '截断不得劈裂多字节 UTF-8 字符');
  } finally {
    await inst.stop();
  }
});

test('T09 [doctor·错误路径] 超时504清理子进程树、CLI不可用503、非零退出无有效报告502且脱敏', async () => {
  // 1) 超时 504 + 清理子进程树
  const instTimeout = await createIsolatedServer('t09-to', {
    extraEnv: { CGUI_DOCTOR_TIMEOUT_MS: '1500' },
    doctorConfig: {
      mode: 'hang',
      arrivedFile: 'hang.pid',
      spawnGrandchildPidFile: 'grandchild.pid',
    },
  });
  let gPid = null;
  let cPid = null;
  try {
    const rTo = await instTimeout.api('POST', '/api/diagnostics/doctor', {});
    assert.equal(rTo.status, 504, rTo.text);
    assert.equal(rTo.body?.code, 'DOCTOR_TIMEOUT');
    assert.ok(typeof rTo.body?.durationMs === 'number' && rTo.body.durationMs >= 1000);

    cPid = Number(instTimeout.readCtlFile('hang.pid'));
    gPid = Number(instTimeout.readCtlFile('grandchild.pid'));
    const allDead = await waitFor(() => !isPidAlive(cPid) && (!gPid || !isPidAlive(gPid)), 5_000, 100);
    assert.equal(allDead, true, `超时后子进程(${cPid})与孙进程(${gPid})均应彻底终止`);
  } finally {
    if (gPid) { try { process.kill(gPid, 'SIGKILL'); } catch {} }
    if (cPid) { try { process.kill(cPid, 'SIGKILL'); } catch {} }
    await instTimeout.stop();
  }

  // 2) 非零退出无有效报告 → 502 DOCTOR_FAILED（带脱敏输出）
  const instFail = await createIsolatedServer('t09-fail', {
    doctorConfig: {
      mode: 'raw',
      stdout: 'fatal crash sk-ant-api03-SECRET_FAIL_502',
      stderr: 'Bearer FailedBearerSecret502',
      exitCode: 2,
    },
  });
  try {
    const r502 = await instFail.api('POST', '/api/diagnostics/doctor', {});
    assert.equal(r502.status, 502, r502.text);
    assert.equal(r502.body?.code, 'DOCTOR_FAILED');
    assert.equal(r502.body?.exitCode, 2);
    assert.equal(r502.body?.signal, null);
    assert.equal(typeof r502.body?.truncated, 'boolean');
    assert.equal(typeof r502.body?.durationMs, 'number');
    assert.equal(r502.text.includes('SECRET_FAIL_502'), false, '502 输出必须脱敏');
    assert.equal(r502.text.includes('FailedBearerSecret502'), false, '502 stderr 必须脱敏');
  } finally {
    await instFail.stop();
  }

  // 3) CLI 不可用 → 503 CLI_UNAVAILABLE
  const instNoCli = await createIsolatedServer('t09-nocli', { noFakeCli: true });
  try {
    const r503 = await instNoCli.api('POST', '/api/diagnostics/doctor', {});
    assert.equal(r503.status, 503, r503.text);
    assert.equal(r503.body?.code, 'CLI_UNAVAILABLE');
  } finally {
    await instNoCli.stop();
  }
});

test('T10 [doctor·并发与幂等] 同键单飞复用不重复启进程，不同上下文全局最多2路并发超限返429且释放后恢复', async () => {
  const inst = await createIsolatedServer('t10', {
    trustDefaultWs: true,
    doctorConfig: {
      mode: 'wait_gate',
      arrivedLogFile: 'arrived.jsonl',
      releaseFile: 'release-gate',
      stdout: makeStandardDoctorReport(),
      exitCode: 0,
    },
  });
  try {
    const wsB = path.join(inst.home, 'ws', 'proj-b');
    fs.mkdirSync(wsB, { recursive: true });
    await inst.trustWorkspaceViaApi(wsB);

    // 1) 同键单飞：并发 2 个无 cwd 请求 → 假 CLI 仅启动 1 次，两者均返 200
    const p1 = inst.api('POST', '/api/diagnostics/doctor', {});
    const p2 = inst.api('POST', '/api/diagnostics/doctor', {});
    const arrivedOne = await waitFor(() => {
      const txt = inst.readCtlFile('arrived.jsonl');
      return txt && txt.trim().split('\n').filter(Boolean).length >= 1;
    }, 8_000);
    assert.equal(arrivedOne, true, '应有 1 个 doctor 进程到达门控点');
    await sleep(250);
    const beforeReleaseCount = (inst.readCtlFile('arrived.jsonl') || '').trim().split('\n').filter(Boolean).length;
    assert.equal(beforeReleaseCount, 1, `同上下文并发应单飞复用，不应起多个进程，实际=${beforeReleaseCount}`);
    inst.touchCtl('release-gate');
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, 200, r1.text);
    assert.equal(r2.status, 200, r2.text);

    // 2) 全局最多 2 路并发：3 个不同上下文（无 cwd、inst.ws、wsB）同时触发 → 第 3 路 429 DOCTOR_BUSY
    try { fs.unlinkSync(path.join(inst.ctl, 'release-gate')); } catch {}
    try { fs.unlinkSync(path.join(inst.ctl, 'arrived.jsonl')); } catch {}

    const q1 = inst.api('POST', '/api/diagnostics/doctor', {});
    const q2 = inst.api('POST', '/api/diagnostics/doctor', { cwd: inst.ws });
    const arrivedTwo = await waitFor(() => {
      const txt = inst.readCtlFile('arrived.jsonl');
      return txt && txt.trim().split('\n').filter(Boolean).length >= 2;
    }, 8_000);
    assert.equal(arrivedTwo, true, '前 2 个不同上下文应进入并发执行');

    const q3 = await inst.api('POST', '/api/diagnostics/doctor', { cwd: wsB });
    assert.equal(q3.status, 429, `第 3 路不同上下文并发应返 429: ${q3.status} ${q3.text}`);
    assert.equal(q3.body?.code, 'DOCTOR_BUSY');

    inst.touchCtl('release-gate');
    const [res1, res2] = await Promise.all([q1, q2]);
    assert.equal(res1.status, 200, res1.text);
    assert.equal(res2.status, 200, res2.text);

    // 释放后恢复可用
    const q3After = await inst.api('POST', '/api/diagnostics/doctor', { cwd: wsB });
    assert.equal(q3After.status, 200, `并发槽位释放后应恢复正常: ${q3After.text}`);
  } finally {
    await inst.stop();
  }
});

// ============================================================================
// 三、POST /api/settings/permissions/validate 权限规则校验（T11–T13）
// ============================================================================

test('T11 [规则校验·主路径] 5种kind枚举、多__首个切分、原串保留(不改写括号内空格)与零磁盘副作用', async () => {
  const inst = await createIsolatedServer('t11');
  try {
    const rawBefore = inst.readSettingsRaw();
    inst.clearCliLogs();

    const cases = [
      // generic
      { list: 'allow', rule: 'Bash(git *)', kind: 'generic', parsed: null },
      { list: 'deny', rule: 'Read(//Users/x/**)', kind: 'generic', parsed: null },
      { list: 'ask', rule: 'WebFetch(domain:example.com)', kind: 'generic', parsed: null },
      // mcp_server
      { list: 'allow', rule: 'mcp__github', kind: 'mcp_server', parsed: { server: 'github' } },
      { list: 'deny', rule: 'mcp__github', kind: 'mcp_server', parsed: { server: 'github' } },
      // mcp_tool（含多 __ 首切分）
      { list: 'allow', rule: 'mcp__github__create_pull_request', kind: 'mcp_tool', parsed: { server: 'github', tool: 'create_pull_request' } },
      { list: 'ask', rule: 'mcp__a__b__c', kind: 'mcp_tool', parsed: { server: 'a', tool: 'b__c' } },
      // mcp_server_wildcard
      { list: 'allow', rule: 'mcp__demo__*', kind: 'mcp_server_wildcard', parsed: { server: 'demo', tool: '*', wildcardScope: 'server_all' } },
      { list: 'allow', rule: 'mcp__github__read*', kind: 'mcp_server_wildcard', parsed: { server: 'github', tool: 'read*', wildcardScope: 'tool_glob' } },
      { list: 'allow', rule: 'mcp__a__b*__ping', kind: 'mcp_server_wildcard', parsed: { server: 'a', tool: 'b*__ping', wildcardScope: 'tool_glob' } },
      { list: 'deny', rule: 'mcp__*', kind: 'mcp_server_wildcard', parsed: { server: '*', tool: null, wildcardScope: 'server_glob' } },
      { list: 'ask', rule: 'mcp__*__ping', kind: 'mcp_server_wildcard', parsed: { server: '*', tool: 'ping', wildcardScope: 'server_glob' } },
      { list: 'deny', rule: 'mcp__a*__b__c', kind: 'mcp_server_wildcard', parsed: { server: 'a*', tool: 'b__c', wildcardScope: 'server_glob' } },
      // mcp_tool_param（含原串保留、括号内空格、盘符消歧、多冒号与嵌套括号）
      {
        list: 'deny',
        rule: 'mcp__github__create_pull_request(repo:acme*)',
        kind: 'mcp_tool_param',
        parsed: { server: 'github', tool: 'create_pull_request', param: 'repo', pattern: 'acme*' },
      },
      {
        list: 'ask',
        rule: 'mcp__a__b__c(k:v)',
        kind: 'mcp_tool_param',
        parsed: { server: 'a', tool: 'b__c', param: 'k', pattern: 'v' },
      },
      {
        list: 'deny',
        rule: 'mcp__demo__ping( repo : acme*)',
        kind: 'mcp_tool_param',
        parsed: { server: 'demo', tool: 'ping', param: 'repo', pattern: 'acme*' },
      },
      {
        list: 'deny',
        rule: 'mcp__demo__ping(C: /secret/*)',
        kind: 'mcp_tool_param',
        parsed: { server: 'demo', tool: 'ping', param: 'C', pattern: '/secret/*' },
      },
      {
        list: 'ask',
        rule: 'mcp__demo__ping(url:https://example.com:8443/a(b))',
        kind: 'mcp_tool_param',
        parsed: { server: 'demo', tool: 'ping', param: 'url', pattern: 'https://example.com:8443/a(b)' },
      },
    ];

    for (const tc of cases) {
      const r = await inst.api('POST', '/api/settings/permissions/validate', { list: tc.list, rule: tc.rule });
      assert.equal(r.status, 200, `${tc.list}:${tc.rule}: ${r.text}`);
      assert.equal(r.body?.valid, true, `${tc.list}:${tc.rule} 应合法: ${r.text}`);
      assert.equal(r.body?.normalized, tc.rule, `normalized 必须原样保留原串: ${tc.rule}`);
      assert.equal(r.body?.kind, tc.kind, `${tc.rule} kind 不符: ${r.text}`);
      assert.deepEqual(r.body?.parsed, tc.parsed, `${tc.rule} parsed 不符: ${r.text}`);
      assert.deepEqual(r.body?.warnings, [], `${tc.rule} 不应产生多余告警: ${r.text}`);
    }

    assert.deepEqual(inst.readSettingsRaw(), rawBefore, '纯校验绝不可修改磁盘');
    assert.deepEqual(inst.readCliLogs(), [], '纯校验绝不可启动子进程');
  } finally {
    await inst.stop();
  }
});

test('T12 [规则校验·非阻断告警与list拦截] 非法list返400；盘符歧义/逗号多参/转义通配返valid:true与精准warnings', async () => {
  const inst = await createIsolatedServer('t12');
  try {
    for (const badList of ['invalid', '', null, 123]) {
      const r = await inst.api('POST', '/api/settings/permissions/validate', { list: badList, rule: 'Bash(git *)' });
      assert.equal(r.status, 400, `list=${JSON.stringify(badList)}: ${r.text}`);
      assert.equal(r.body?.code, 'INVALID_RULE_LIST');
    }

    const warnCases = [
      { rule: 'mcp__demo__ping(C:/secret/*)', code: 'WIN_DRIVE_AMBIGUOUS' },
      { rule: 'mcp__demo__ping(C:\\secret\\*)', code: 'WIN_DRIVE_AMBIGUOUS' },
      { rule: 'mcp__demo__ping(a:1, b:2)', code: 'MULTI_PARAM_HINT' },
      { rule: 'mcp__demo__ping(repo:a\\*b)', code: 'WILDCARD_ESCAPE_HINT' },
      { rule: 'mcp__demo__ping(repo:foo?bar)', code: 'WILDCARD_ESCAPE_HINT' },
    ];
    for (const wc of warnCases) {
      const r = await inst.api('POST', '/api/settings/permissions/validate', { list: 'deny', rule: wc.rule });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.body?.valid, true, `${wc.rule} 告警不应阻断: ${r.text}`);
      assert.equal(r.body?.normalized, wc.rule);
      const hit = (r.body?.warnings || []).find((w) => w.code === wc.code);
      assert.ok(hit && typeof hit.message === 'string' && hit.message.trim().length > 0, `${wc.rule} 应产生 ${wc.code}: ${r.text}`);
    }

    // 对照组：path:C:/secret/* 无盘符歧义告警
    const okPath = await inst.api('POST', '/api/settings/permissions/validate', { list: 'deny', rule: 'mcp__demo__ping(path:C:/secret/*)' });
    assert.equal(okPath.status, 200);
    assert.equal(okPath.body?.valid, true);
    assert.deepEqual(okPath.body?.warnings, []);
  } finally {
    await inst.stop();
  }
});

test('T13 [规则校验·非法规则错误码矩阵] 精确拦截13类非法规则与allow栏参数/通配server限制', async () => {
  const inst = await createIsolatedServer('t13');
  try {
    const invalidCases = [
      { list: 'deny', rule: 123, code: 'INVALID_RULE_TYPE' },
      { list: 'deny', rule: '', code: 'EMPTY_OR_UNTRIMMED_RULE' },
      { list: 'deny', rule: ' Bash(git *)', code: 'EMPTY_OR_UNTRIMMED_RULE' },
      { list: 'deny', rule: `mcp__demo__ping(repo:${'a'.repeat(1020)})`, code: 'RULE_TOO_LONG' },
      { list: 'deny', rule: 'mcp__demo__ping(repo:a\nb)', code: 'CONTROL_CHAR_FORBIDDEN' },
      { list: 'deny', rule: 'mcp__demo__ping(repo:a\tb)', code: 'CONTROL_CHAR_FORBIDDEN' },
      { list: 'deny', rule: 'mcp__demo__ping(repo:\u202ebad)', code: 'CONTROL_CHAR_FORBIDDEN' },
      { list: 'deny', rule: 'mcp__demo__ping(repo:acme', code: 'MALFORMED_RULE_PARENS' },
      { list: 'deny', rule: 'mcp__demo__ping(repo:acme*)extra', code: 'MALFORMED_RULE_PARENS' },
      { list: 'deny', rule: 'mcp__a)b__c(k:v)', code: 'MALFORMED_RULE_PARENS' },
      { list: 'deny', rule: 'mcp__demo__ping)x', code: 'MALFORMED_RULE_PARENS' },
      { list: 'deny', rule: 'mcp__demo__ping()', code: 'EMPTY_SPECIFIER' },
      { list: 'deny', rule: 'mcp__demo__ping(   )', code: 'EMPTY_SPECIFIER' },
      { list: 'allow', rule: 'Bash()', code: 'EMPTY_SPECIFIER' },
      { list: 'allow', rule: 'Bash(   )', code: 'EMPTY_SPECIFIER' },
      { list: 'deny', rule: 'mcp__', code: 'INVALID_MCP_TOOL_NAME' },
      { list: 'deny', rule: 'mcp____tool', code: 'INVALID_MCP_TOOL_NAME' },
      { list: 'deny', rule: 'mcp__srv__', code: 'INVALID_MCP_TOOL_NAME' },
      { list: 'deny', rule: 'mcp__a____b', code: 'INVALID_MCP_TOOL_NAME' },
      { list: 'deny', rule: 'mcp__a__b__', code: 'INVALID_MCP_TOOL_NAME' },
      { list: 'deny', rule: 'mcp__a____b(k:v)', code: 'INVALID_MCP_TOOL_NAME' },
      { list: 'deny', rule: 'mcp__srv __tool', code: 'INVALID_MCP_TOOL_NAME' },
      { list: 'allow', rule: 'mcp__demo__ping(repo:acme*)', code: 'MCP_PARAM_ONLY_DENY_ASK' },
      { list: 'allow', rule: 'mcp__*__ping', code: 'MCP_WILDCARD_SERVER_ONLY_DENY_ASK' },
      { list: 'allow', rule: 'mcp__a*__b__c', code: 'MCP_WILDCARD_SERVER_ONLY_DENY_ASK' },
      { list: 'allow', rule: 'mcp__*', code: 'MCP_WILDCARD_SERVER_ONLY_DENY_ASK' },
      { list: 'deny', rule: 'mcp__demo(repo:acme*)', code: 'MCP_PARAM_SINGLE_TOOL_ONLY' },
      { list: 'deny', rule: 'mcp__demo__*(repo:acme*)', code: 'MCP_PARAM_SINGLE_TOOL_ONLY' },
      { list: 'deny', rule: 'mcp__*__ping(repo:acme*)', code: 'MCP_PARAM_SINGLE_TOOL_ONLY' },
      { list: 'deny', rule: 'mcp__demo__read*(repo:acme*)', code: 'MCP_PARAM_SINGLE_TOOL_ONLY' },
      { list: 'deny', rule: 'mcp__demo__ping(justvalue)', code: 'MCP_PARAM_MISSING_COLON' },
      { list: 'deny', rule: 'mcp__demo__ping(:acme)', code: 'MCP_PARAM_INVALID_NAME' },
      { list: 'deny', rule: 'mcp__demo__ping(k v:acme)', code: 'MCP_PARAM_INVALID_NAME' },
      { list: 'deny', rule: 'mcp__demo__ping(repo:)', code: 'MCP_PARAM_EMPTY_VALUE' },
      { list: 'deny', rule: 'mcp__demo__ping(repo:   )', code: 'MCP_PARAM_EMPTY_VALUE' },
    ];

    for (const ic of invalidCases) {
      const r = await inst.api('POST', '/api/settings/permissions/validate', { list: ic.list, rule: ic.rule });
      assert.equal(r.status, 200, `${ic.list}:${String(ic.rule)}: ${r.text}`);
      assert.equal(r.body?.valid, false, `${ic.list}:${String(ic.rule)} 必须被拦截: ${r.text}`);
      assert.equal(r.body?.code, ic.code, `${ic.list}:${String(ic.rule)} 错误码不符，期望 ${ic.code}，实际 ${r.text}`);
      assert.ok(typeof r.body?.error === 'string' && r.body.error.trim().length > 0);
    }
  } finally {
    await inst.stop();
  }
});

// ============================================================================
// 四、PUT /api/settings/permissions 与 PUT /api/settings（T14–T16）
// ============================================================================

test('T14 [权限原子读写·主路径与边界] 单步add/update/remove幂等、原生键保留、各栏独立历史豁免禁跨栏、单栏500上限', async () => {
  const inst = await createIsolatedServer('t14', {
    initialSettings: {
      env: { KEEP_ME: '1' },
      permissions: {
        additionalDirectories: ['/tmp/preserved-dir'],
        defaultMode: 'default',
        denyInsteadOfPrompting: true,
        webFetchAllowRulesSkipAsk: true,
        allow: ['mcp__legacy__bad(k:v)'],
        deny: ['mcp__legacy__empty()'],
      },
    },
  });

  try {
    // 1) 单步 add（带告警原串写入）+ 重复 add 幂等
    const ruleWarn = 'mcp__demo__ping(C:/secret/*)';
    const a1 = await inst.api('PUT', '/api/settings/permissions', { op: 'add', list: 'deny', rule: ruleWarn });
    assert.equal(a1.status, 200, a1.text);
    assert.equal(a1.body?.ok, true);
    assert.ok(a1.body?.permissions?.deny?.includes(ruleWarn));
    const wHit = (a1.body?.warnings || []).find((w) => w.code === 'WIN_DRIVE_AMBIGUOUS' && w.list === 'deny' && w.rule === ruleWarn);
    assert.ok(wHit, `add 应返回带 list/rule 的告警: ${a1.text}`);

    const aDup = await inst.api('PUT', '/api/settings/permissions', { op: 'add', list: 'deny', rule: ruleWarn });
    assert.equal(aDup.status, 200, aDup.text);
    assert.equal(aDup.body.permissions.deny.filter((x) => x === ruleWarn).length, 1, '重复 add 必须幂等不重复');

    // 非法 add 拒 400 且不改盘
    const rawBeforeBad = inst.readSettingsRaw();
    const aBad = await inst.api('PUT', '/api/settings/permissions', { op: 'add', list: 'allow', rule: 'mcp__demo__ping(repo:acme*)' });
    assert.equal(aBad.status, 400, aBad.text);
    assert.equal(aBad.body?.code, 'MCP_PARAM_ONLY_DENY_ASK');
    assert.deepEqual(inst.readSettingsRaw(), rawBeforeBad);

    // 2) 单步 update：原规则不存在 404；新规则非法 400；合法原地替换
    const u404 = await inst.api('PUT', '/api/settings/permissions', { op: 'update', list: 'deny', prevRule: 'mcp__none__x', rule: 'mcp__demo__ping(repo:a*)' });
    assert.equal(u404.status, 404, u404.text);
    assert.equal(u404.body?.code, 'RULE_NOT_FOUND');

    const u400 = await inst.api('PUT', '/api/settings/permissions', { op: 'update', list: 'deny', prevRule: ruleWarn, rule: 'mcp__demo__ping(repo:)' });
    assert.equal(u400.status, 400, u400.text);
    assert.equal(u400.body?.code, 'MCP_PARAM_EMPTY_VALUE');

    const replaced = 'mcp__demo__ping(C: /secret/*)';
    const uOk = await inst.api('PUT', '/api/settings/permissions', { op: 'update', list: 'deny', prevRule: ruleWarn, rule: replaced });
    assert.equal(uOk.status, 200, uOk.text);
    assert.ok(uOk.body.permissions.deny.includes(replaced) && !uOk.body.permissions.deny.includes(ruleWarn));

    // 3) 单步 remove：不存在幂等 200 removed:false 不改盘；历史畸形规则可被删除且清空栏位删键
    const rawBeforeRm = inst.readSettingsRaw();
    const rmMissing = await inst.api('PUT', '/api/settings/permissions', { op: 'remove', list: 'ask', rule: 'mcp__absent__tool' });
    assert.equal(rmMissing.status, 200, rmMissing.text);
    assert.equal(rmMissing.body?.ok, true);
    assert.equal(rmMissing.body?.removed, false);
    assert.deepEqual(rmMissing.body?.warnings, []);
    assert.deepEqual(inst.readSettingsRaw(), rawBeforeRm, '删除不存在项不得改盘');

    const rmBadType = await inst.api('PUT', '/api/settings/permissions', { op: 'remove', list: 'allow', rule: 999 });
    assert.equal(rmBadType.status, 400);
    assert.equal(rmBadType.body?.code, 'INVALID_RULE_TYPE');
    const rmBadWs = await inst.api('PUT', '/api/settings/permissions', { op: 'remove', list: 'allow', rule: ' Bash(ls) ' });
    assert.equal(rmBadWs.status, 400);
    assert.equal(rmBadWs.body?.code, 'EMPTY_OR_UNTRIMMED_RULE');

    const rmLegacy = await inst.api('PUT', '/api/settings/permissions', { op: 'remove', list: 'allow', rule: 'mcp__legacy__bad(k:v)' });
    assert.equal(rmLegacy.status, 200, rmLegacy.text);
    assert.equal(rmLegacy.body?.removed, true);
    assert.deepEqual(rmLegacy.body?.warnings, []);
    assert.equal(Object.prototype.hasOwnProperty.call(inst.readSettingsJson().permissions, 'allow'), false, '清空 allow 栏后应删除空 allow 键');

    // 4) 整组模式：保留未传栏位与全部原生 permissions 键；同栏历史豁免但跨栏搬运拒 400
    const gCross = await inst.api('PUT', '/api/settings/permissions', {
      permissions: { ask: ['mcp__legacy__empty()'] },
    });
    assert.equal(gCross.status, 400, `跨栏搬运 deny 历史非法规则到 ask 必须拒 400: ${gCross.text}`);

    const gOk = await inst.api('PUT', '/api/settings/permissions', {
      permissions: {
        deny: ['mcp__legacy__empty()', 'mcp__demo__ping(repo:prod*)'],
        ask: ['mcp__demo__ping(repo:staging*)'],
      },
    });
    assert.equal(gOk.status, 200, gOk.text);
    const saved = inst.readSettingsJson();
    assert.deepEqual(saved.permissions.additionalDirectories, ['/tmp/preserved-dir']);
    assert.equal(saved.permissions.defaultMode, 'default');
    assert.equal(saved.permissions.denyInsteadOfPrompting, true);
    assert.equal(saved.permissions.webFetchAllowRulesSkipAsk, true);

    // 传入空数组删除空列表键
    const gClearAsk = await inst.api('PUT', '/api/settings/permissions', { permissions: { ask: [] } });
    assert.equal(gClearAsk.status, 200, gClearAsk.text);
    assert.equal(Object.prototype.hasOwnProperty.call(inst.readSettingsJson().permissions, 'ask'), false);

    // 5) 单栏 500 条上限
    const rules500 = Array.from({ length: 500 }, (_, i) => `mcp__demo__ping(id:v${i})`);
    const g500 = await inst.api('PUT', '/api/settings/permissions', { permissions: { ask: rules500 } });
    assert.equal(g500.status, 200, g500.text);

    const a501 = await inst.api('PUT', '/api/settings/permissions', { op: 'add', list: 'ask', rule: 'mcp__demo__ping(id:v500)' });
    assert.equal(a501.status, 400, a501.text);
    assert.equal(a501.body?.code, 'RULE_LIST_TOO_LARGE');

    const g501 = await inst.api('PUT', '/api/settings/permissions', { permissions: { ask: [...rules500, 'mcp__demo__ping(id:v500)'] } });
    assert.equal(g501.status, 400, g501.text);
    assert.equal(g501.body?.code, 'RULE_LIST_TOO_LARGE');
  } finally {
    await inst.stop();
  }
});

test('T15 [权限读写·错误与安全] 异常输入错误码、PUT /api/settings同步约束、损坏/不可读settings返409不覆盖、非法CLAUDE_CONFIG_DIR回落落盘', async () => {
  const inst = await createIsolatedServer('t15', {
    initialSettings: {
      env: {},
      permissions: { deny: ['mcp__legacy__bad()'] },
    },
  });

  try {
    // 1) PUT /api/settings/permissions 全部 400 异常输入码
    const badReqs = [
      { body: null, rawBody: '[]', code: 'INVALID_INPUT' },
      { body: {}, code: 'INVALID_INPUT' },
      { body: { op: 'add', list: 'deny', rule: 'Bash(ls)', permissions: { deny: [] } }, code: 'INVALID_INPUT' },
      { body: { op: 'upsert', list: 'deny', rule: 'Bash(ls)' }, code: 'INVALID_OP' },
      { body: { op: 'add', list: 'badlist', rule: 'Bash(ls)' }, code: 'INVALID_RULE_LIST' },
      { body: { op: 'update', list: 'deny', rule: 'Bash(ls)' }, code: 'INVALID_PREV_RULE' },
      { body: { permissions: null }, code: 'INVALID_PERMISSIONS_OBJECT' },
      { body: { permissions: [] }, code: 'INVALID_PERMISSIONS_OBJECT' },
      { body: { permissions: { allow: 'not-array' } }, code: 'INVALID_PERMISSIONS_OBJECT' },
      { body: null, rawBody: '{"permissions":{"__proto__":{"polluted":true}}}', code: 'INVALID_PERMISSIONS_OBJECT' },
      { body: { permissions: { deny: [123] } }, code: 'INVALID_RULE_TYPE' },
    ];
    for (const br of badReqs) {
      const r = await inst.api('PUT', '/api/settings/permissions', br.body, br.rawBody ? { rawBody: br.rawBody } : {});
      assert.equal(r.status, 400, `期望 400(${br.code})，实际: ${r.status} ${r.text}`);
      assert.equal(r.body?.code, br.code, `错误码不符: ${r.text}`);
    }

    // 2) PUT /api/settings 同步约束
    const snapBefore = inst.readSettingsRaw();
    for (const raw of ['{"permissions":null}', '{"permissions":[]}', '{"permissions":"bad"}', '{"permissions":{"constructor":{}}}']) {
      const r = await inst.api('PUT', '/api/settings', null, { rawBody: raw });
      assert.equal(r.status, 400, `${raw}: ${r.status} ${r.text}`);
      assert.equal(r.body?.code, 'INVALID_PERMISSIONS_OBJECT');
    }
    const rBadAllow = await inst.api('PUT', '/api/settings', { permissions: { allow: ['mcp__demo__ping(k:v)'] } });
    assert.equal(rBadAllow.status, 400, rBadAllow.text);
    assert.equal(rBadAllow.body?.code, 'MCP_PARAM_ONLY_DENY_ASK');
    assert.deepEqual(inst.readSettingsRaw(), snapBefore, '非法 PUT /api/settings 不得改盘');

    // 不触及 permissions 时不被历史非法规则阻断
    const rUnrelated = await inst.api('PUT', '/api/settings', { customFlagT15: true });
    assert.equal(rUnrelated.status, 200, rUnrelated.text);
    assert.equal(inst.readSettingsJson().customFlagT15, true);

    // 3) 损坏 settings.json → 两写接口均返 409 CONFIG_CORRUPT 且原字节不变
    for (const corruptContent of ['{broken-json', '', '["array-top-level"]']) {
      fs.writeFileSync(inst.settingsPath, corruptContent, 'utf8');
      const rP = await inst.api('PUT', '/api/settings/permissions', { op: 'add', list: 'deny', rule: 'Bash(rm *)' });
      assert.equal(rP.status, 409, `corrupt(${corruptContent}) permissions: ${rP.status} ${rP.text}`);
      assert.equal(rP.body?.code, 'CONFIG_CORRUPT');
      assert.equal(fs.readFileSync(inst.settingsPath, 'utf8'), corruptContent, '损坏文件必须逐字节不变');

      const rS = await inst.api('PUT', '/api/settings', { customFlagT15: false });
      assert.equal(rS.status, 409, `corrupt(${corruptContent}) settings: ${rS.status} ${rS.text}`);
      assert.equal(rS.body?.code, 'CONFIG_CORRUPT');
      assert.equal(fs.readFileSync(inst.settingsPath, 'utf8'), corruptContent);
    }

    // 4) 不可读 settings.json（用目录占位稳定跨平台触发 EISDIR）→ 两写接口均返 409 CONFIG_UNREADABLE
    fs.unlinkSync(inst.settingsPath);
    fs.mkdirSync(inst.settingsPath);
    const rUnP = await inst.api('PUT', '/api/settings/permissions', { op: 'add', list: 'deny', rule: 'Bash(rm *)' });
    assert.equal(rUnP.status, 409, rUnP.text);
    assert.equal(rUnP.body?.code, 'CONFIG_UNREADABLE');
    assert.equal(fs.statSync(inst.settingsPath).isDirectory(), true, '不可读目标绝不可被覆盖');

    const rUnS = await inst.api('PUT', '/api/settings', { customFlagT15: false });
    assert.equal(rUnS.status, 409, rUnS.text);
    assert.equal(rUnS.body?.code, 'CONFIG_UNREADABLE');
  } finally {
    await inst.stop();
  }

  // 5) 非法 CLAUDE_CONFIG_DIR（相对路径 / ~）→ 写盘一律落回默认 ~/.claude/settings.json，绝不写工作区
  const instFallback = await createIsolatedServer('t15-fb', {
    extraEnv: { CLAUDE_CONFIG_DIR: './relative-never-create-t15' },
  });
  try {
    const rFb = await instFallback.api('PUT', '/api/settings/permissions', { op: 'add', list: 'deny', rule: 'mcp__demo__ping(repo:sec*)' });
    assert.equal(rFb.status, 200, rFb.text);
    assert.ok(instFallback.readSettingsJson().permissions.deny.includes('mcp__demo__ping(repo:sec*)'));
    assert.equal(fs.existsSync(path.join(instFallback.ws, 'relative-never-create-t15')), false);
    assert.equal(fs.existsSync(path.join(WORKTREE, 'relative-never-create-t15')), false);
  } finally {
    await instFallback.stop();
  }
});

test('T16 [权限读写·并发互斥] PUT /api/settings 与 PUT /api/settings/permissions 并发混合写入不丢数据、不损JSON且失败不阻塞后续', async () => {
  const inst = await createIsolatedServer('t16');
  try {
    const expectedRules = Array.from({ length: 6 }, (_, i) => `mcp__demo__ping(idx:item${i})`);
    const expectedFlags = Array.from({ length: 4 }, (_, i) => `concFlag_${i}`);

    const jobs = [
      ...expectedRules.map((rule) => inst.api('PUT', '/api/settings/permissions', { op: 'add', list: 'deny', rule })),
      ...expectedFlags.map((k, i) => inst.api('PUT', '/api/settings', { [k]: `val_${i}` })),
      // 夹杂 2 个非法写请求，确保单次失败不破坏锁或数据
      inst.api('PUT', '/api/settings/permissions', { op: 'add', list: 'allow', rule: 'mcp__demo__ping(bad:1)' }),
      inst.api('PUT', '/api/settings', { permissions: null }),
    ];

    const results = await Promise.all(jobs);
    const okPart = results.slice(0, expectedRules.length + expectedFlags.length);
    const badPart = results.slice(expectedRules.length + expectedFlags.length);

    for (const r of okPart) assert.equal(r.status, 200, `并发合法写应 200: ${r.status} ${r.text}`);
    for (const r of badPart) assert.equal(r.status, 400, `并发非法写应 400: ${r.status} ${r.text}`);

    const saved = inst.readSettingsJson();
    for (const rule of expectedRules) {
      assert.ok(saved.permissions?.deny?.includes(rule), `并发写丢失规则 ${rule}: ${JSON.stringify(saved.permissions)}`);
    }
    for (let i = 0; i < expectedFlags.length; i += 1) {
      assert.equal(saved[expectedFlags[i]], `val_${i}`, `并发写丢失顶层键 ${expectedFlags[i]}`);
    }

    // 失败后后续写依然畅通
    const afterRes = await inst.api('PUT', '/api/settings/permissions', { op: 'add', list: 'ask', rule: 'mcp__demo__ping(after:ok)' });
    assert.equal(afterRes.status, 200, afterRes.text);
    assert.ok(inst.readSettingsJson().permissions?.ask?.includes('mcp__demo__ping(after:ok)'));
  } finally {
    await inst.stop();
  }
});

// ============================================================================
// 五、运行时 MCP 参数级 deny / ask 规则一致性（T17–T19）
// ============================================================================

test('T17 [运行时·deny参数规则与热刷新] 覆盖自动执行/allow与acceptEdits/dontAsk/bypassPermissions；未命中放行；改配置后新消息立即生效', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t17');
  const ws = await inst.openWs();
  try {
    // 启用 demo MCP 服务器「自动执行」+ 配置工具级 allow + 参数级 deny
    const autoOn = await inst.api('PUT', '/api/mcp/demo/autoapprove', { on: true });
    assert.equal(autoOn.status, 200, autoOn.text);

    const setPerms = await inst.api('PUT', '/api/settings/permissions', {
      permissions: {
        allow: ['mcp__demo__ping'],
        deny: ['mcp__demo__ping(repo:secret*)'],
      },
    });
    assert.equal(setPerms.status, 200, setPerms.text);

    // 依次在 acceptEdits / dontAsk / bypassPermissions 三种模式下验证：命中 deny 必拒、未命中必放行
    for (const mode of ['acceptEdits', 'dontAsk', 'bypassPermissions']) {
      const sid = crypto.randomUUID();
      const idBlocked = `toolu_t17_blk_${mode}_${uniq()}`;
      const idAllowed = `toolu_t17_ok_${mode}_${uniq()}`;
      const scriptName = `t17-${mode}`;
      inst.writeScript(scriptName, [
        { tool: { id: idBlocked, name: 'mcp__demo__ping', input: { repo: 'secret-core' } } },
        { tool: { id: idAllowed, name: 'mcp__demo__ping', input: { repo: 'public-docs' } } },
        { say: `T17_${mode}_DONE` },
      ]);

      const c = await inst.api('POST', '/api/chat', {
        sessionId: sid,
        cwd: inst.ws,
        prompt: `T17 ${mode} R321_SCRIPT:${scriptName}`,
        permissionMode: mode,
      });
      assert.equal(c.status, 200, c.text);
      const sse = inst.openSse(c.body.pid);
      assert.ok(await sse.waitEvent((e) => e && e.type === 'done', 15_000), `${mode} 回合应在超时内完成`);
      sse.close();

      const logs = inst.readCliLogs().filter((r) => r.kind === 'tool_outcome' && r.sid === sid);
      const outBlk = logs.find((r) => r.toolUseId === idBlocked);
      const outOk = logs.find((r) => r.toolUseId === idAllowed);
      assert.ok(outBlk && outBlk.outcome.startsWith('denied_'), `${mode}: 命中 deny 参数规则必须被拒绝，实际=${JSON.stringify(outBlk)}`);
      assert.ok(outOk && outOk.outcome.startsWith('executed_'), `${mode}: 未命中 deny 参数规则应正常放行，实际=${JSON.stringify(outOk)}`);
      assert.equal(
        ws.msgs.filter((m) => m?.type === 'permission:request' && m.request?.toolUseID === idBlocked).length,
        0,
        `${mode}: deny 规则不应弹确认卡`,
      );
    }

    // 热刷新验证：常驻会话首轮完成后，分别经 PUT /api/settings/permissions 与 PUT /api/settings 追加 deny 规则，后续新消息立即生效
    const hotSid = crypto.randomUUID();
    const idBefore = `toolu_t17_hot0_${uniq()}`;
    inst.writeScript('t17-hot0', [{ tool: { id: idBefore, name: 'mcp__demo__ping', input: { repo: 'hot-rule-1' } } }]);
    const c0 = await inst.api('POST', '/api/chat', { sessionId: hotSid, cwd: inst.ws, prompt: 'hot0 R321_SCRIPT:t17-hot0', permissionMode: 'bypassPermissions' });
    assert.equal(c0.status, 200, c0.text);
    const s0 = inst.openSse(c0.body.pid);
    await s0.waitEvent((e) => e && e.type === 'done', 15_000);
    s0.close();
    assert.ok(inst.readCliLogs().find((r) => r.kind === 'tool_outcome' && r.toolUseId === idBefore)?.outcome.startsWith('executed_'));

    // 经 PUT /api/settings/permissions 新增 deny
    const addHot1 = await inst.api('PUT', '/api/settings/permissions', { op: 'add', list: 'deny', rule: 'mcp__demo__ping(repo:hot-rule-1*)' });
    assert.equal(addHot1.status, 200, addHot1.text);
    const idHot1 = `toolu_t17_hot1_${uniq()}`;
    inst.writeScript('t17-hot1', [{ tool: { id: idHot1, name: 'mcp__demo__ping', input: { repo: 'hot-rule-1' } } }]);
    const c1 = await inst.api('POST', '/api/chat', { sessionId: hotSid, cwd: inst.ws, prompt: 'hot1 R321_SCRIPT:t17-hot1', permissionMode: 'bypassPermissions' });
    assert.equal(c1.status, 200, c1.text);
    const s1 = inst.openSse(c1.body.pid);
    await s1.waitEvent((e) => e && e.type === 'done', 15_000);
    s1.close();
    const outHot1 = inst.readCliLogs().find((r) => r.kind === 'tool_outcome' && r.toolUseId === idHot1);
    assert.ok(outHot1?.outcome.startsWith('denied_'), `PUT /api/settings/permissions 写盘后后续消息须立即生效: ${JSON.stringify(outHot1)}`);

    // 经 PUT /api/settings 新增 deny
    const curPerms = inst.readSettingsJson().permissions || {};
    const addHot2 = await inst.api('PUT', '/api/settings', {
      permissions: { ...curPerms, deny: [...(curPerms.deny || []), 'mcp__demo__ping(repo:hot-rule-2*)'] },
    });
    assert.equal(addHot2.status, 200, addHot2.text);
    const idHot2 = `toolu_t17_hot2_${uniq()}`;
    inst.writeScript('t17-hot2', [{ tool: { id: idHot2, name: 'mcp__demo__ping', input: { repo: 'hot-rule-2' } } }]);
    const c2 = await inst.api('POST', '/api/chat', { sessionId: hotSid, cwd: inst.ws, prompt: 'hot2 R321_SCRIPT:t17-hot2', permissionMode: 'bypassPermissions' });
    assert.equal(c2.status, 200, c2.text);
    const s2 = inst.openSse(c2.body.pid);
    await s2.waitEvent((e) => e && e.type === 'done', 15_000);
    s2.close();
    const outHot2 = inst.readCliLogs().find((r) => r.kind === 'tool_outcome' && r.toolUseId === idHot2);
    assert.ok(outHot2?.outcome.startsWith('denied_'), `PUT /api/settings 写盘后后续消息须立即生效: ${JSON.stringify(outHot2)}`);
  } finally {
    ws.close();
    await inst.stop();
  }
});

test('T18 [运行时·ask参数规则与优先级] 覆盖自动执行与各模式弹卡、禁always/noSession、dontAsk与无头拒绝、plan硬拒绝不放宽', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t18');
  const ws = await inst.openWs();
  try {
    const autoOn = await inst.api('PUT', '/api/mcp/demo/autoapprove', { on: true });
    assert.equal(autoOn.status, 200, autoOn.text);

    const setPerms = await inst.api('PUT', '/api/settings/permissions', {
      permissions: {
        ask: ['mcp__demo__ping(repo:prod*)', 'Edit'],
      },
    });
    assert.equal(setPerms.status, 200, setPerms.text);

    // 1) bypassPermissions 与 acceptEdits 下命中 ask 绝不自动放行：必弹卡、标 noAlways & noSession、提交 always:true 不写 allow；未命中入参正常放行
    for (const mode of ['bypassPermissions', 'acceptEdits']) {
      const sid = crypto.randomUUID();
      const idAsk = `toolu_t18_ask_${mode}_${uniq()}`;
      const idSafe = `toolu_t18_safe_${mode}_${uniq()}`;
      inst.writeScript(`t18-${mode}`, [
        { tool: { id: idAsk, name: 'mcp__demo__ping', input: { repo: 'prod-db' } } },
        { tool: { id: idSafe, name: 'mcp__demo__ping', input: { repo: 'dev-db' } } },
        { say: `T18_${mode}_END` },
      ]);

      const c = await inst.api('POST', '/api/chat', {
        sessionId: sid,
        cwd: inst.ws,
        prompt: `T18 ${mode} R321_SCRIPT:t18-${mode}`,
        permissionMode: mode,
      });
      assert.equal(c.status, 200, c.text);
      const sse = inst.openSse(c.body.pid);

      const reqMsg = await ws.waitMsg((m) => m?.type === 'permission:request' && m.request?.toolUseID === idAsk, 15_000);
      assert.ok(reqMsg, `${mode}: 命中 ask 参数规则即使勾选自动执行也必须弹确认卡`);
      const card = reqMsg.request;
      assert.equal(card.noAlways, true, `${mode}: ask 规则确认卡必须标 noAlways: true: ${JSON.stringify(card)}`);
      assert.equal(card.noSession, true, `${mode}: ask 规则确认卡必须标 noSession: true: ${JSON.stringify(card)}`);

      // 故意提交 always: true，服务端绝不得写入 permissions.allow
      const allowTry = await inst.respondPermission(
        card.id,
        { decision: 'allow', always: true, userConfirmed: true },
        { nonce: card.nonce },
      );
      if (allowTry.status !== 200) {
        // 若服务端显式拒绝 always:true，再用仅此次放行让回合结束
        const fallbackAllow = await inst.respondPermission(
          card.id,
          { decision: 'allow', always: false, userConfirmed: true },
          { nonce: card.nonce },
        );
        assert.equal(fallbackAllow.status, 200, fallbackAllow.text);
      }

      assert.ok(await sse.waitEvent((e) => e && e.type === 'done', 15_000));
      sse.close();

      const savedAllow = inst.readSettingsJson()?.permissions?.allow || [];
      assert.equal(savedAllow.length, 0, `${mode}: ask 规则确认卡提交 always:true 绝不可写入 permissions.allow: ${JSON.stringify(savedAllow)}`);

      const outSafe = inst.readCliLogs().find((r) => r.kind === 'tool_outcome' && r.toolUseId === idSafe);
      assert.ok(outSafe?.outcome.startsWith('executed_'), `${mode}: 同工具未命中 ask 入参应正常自动放行: ${JSON.stringify(outSafe)}`);
    }

    // 2) dontAsk 模式下命中 ask 确定性拒绝、不因自动执行放行、不弹卡
    const sidDont = crypto.randomUUID();
    const idDont = `toolu_t18_dont_${uniq()}`;
    inst.writeScript('t18-dont', [{ tool: { id: idDont, name: 'mcp__demo__ping', input: { repo: 'prod-dont' } } }]);
    const cDont = await inst.api('POST', '/api/chat', {
      sessionId: sidDont,
      cwd: inst.ws,
      prompt: 'T18 dontAsk R321_SCRIPT:t18-dont',
      permissionMode: 'dontAsk',
    });
    assert.equal(cDont.status, 200, cDont.text);
    const sseDont = inst.openSse(cDont.body.pid);
    assert.ok(await sseDont.waitEvent((e) => e && e.type === 'done', 15_000));
    sseDont.close();
    const outDont = inst.readCliLogs().find((r) => r.kind === 'tool_outcome' && r.toolUseId === idDont);
    assert.ok(outDont?.outcome.startsWith('denied_'), `dontAsk 下命中 ask 必须确定性拒绝: ${JSON.stringify(outDont)}`);
    assert.equal(ws.msgs.filter((m) => m?.type === 'permission:request' && m.request?.toolUseID === idDont).length, 0);

    // 3) plan 模式下绝不反向放宽原有硬拒绝（Edit 即使配置在 permissions.ask 中，在 plan 模式下仍直接拒绝不弹卡）
    const sidPlan = crypto.randomUUID();
    const idPlanEdit = `toolu_t18_plan_edit_${uniq()}`;
    inst.writeScript('t18-plan', [
      { tool: { id: idPlanEdit, name: 'Edit', input: { file_path: path.join(inst.ws, 'src.js'), old_string: 'a', new_string: 'b' } } },
    ]);
    const cPlan = await inst.api('POST', '/api/chat', {
      sessionId: sidPlan,
      cwd: inst.ws,
      prompt: 'T18 plan R321_SCRIPT:t18-plan',
      permissionMode: 'plan',
    });
    assert.equal(cPlan.status, 200, cPlan.text);
    const ssePlan = inst.openSse(cPlan.body.pid);
    assert.ok(await ssePlan.waitEvent((e) => e && e.type === 'done', 15_000));
    ssePlan.close();
    const outPlan = inst.readCliLogs().find((r) => r.kind === 'tool_outcome' && r.toolUseId === idPlanEdit);
    assert.ok(outPlan?.outcome.startsWith('denied_'), `plan 模式下修改源文件即使命中 permissions.ask 也必须维持直接拒绝: ${JSON.stringify(outPlan)}`);
    assert.equal(ws.msgs.filter((m) => m?.type === 'permission:request' && m.request?.toolUseID === idPlanEdit).length, 0, 'plan 模式硬拒绝不得反向放宽为人工确认卡');

    // 4) 无头自动化模式下命中 ask 规则立即确定性拒绝、绝不放行、零弹卡
    const idHeadless = `toolu_t18_headless_${uniq()}`;
    inst.writeScript('t18-headless', [{ tool: { id: idHeadless, name: 'mcp__demo__ping', input: { repo: 'prod-headless' } } }]);
    const createTask = await inst.api('POST', '/api/automations', {
      name: 'R321 无头自动化 MCP ask 拒绝验证',
      cwd: inst.ws,
      prompt: 'R321 headless R321_SCRIPT:t18-headless',
      scheduleType: 'cron',
      cronExpr: '0 9 * * 1-5',
      timezone: 'Asia/Shanghai',
      permissionMode: 'bypassPermissions',
      confirmBypass: true,
      enabled: false,
    });
    assert.equal(createTask.status, 201, createTask.text);
    const taskId = createTask.body?.task?.id;
    const trig = await inst.api('POST', `/api/automations/${encodeURIComponent(taskId)}/run`, {});
    assert.ok([200, 201, 202].includes(trig.status), trig.text);
    const runId = trig.body?.run?.id;
    const finishedRun = await waitFor(async () => {
      const r = await inst.api('GET', `/api/automations/runs?taskId=${encodeURIComponent(taskId)}`);
      const runs = Array.isArray(r.body) ? r.body : (r.body?.runs || []);
      const hit = runs.find((x) => x.id === runId);
      return hit && ['succeeded', 'failed', 'timed_out', 'cancelled', 'error'].includes(hit.status) ? hit : null;
    }, 20_000, 100);
    assert.ok(finishedRun, '无头自动化任务应在超时内结束');
    const outHeadless = inst.readCliLogs().find((r) => r.kind === 'tool_outcome' && r.toolUseId === idHeadless);
    assert.ok(outHeadless?.outcome.startsWith('denied_'), `无头自动化命中 ask 规则必须立即确定性拒绝: ${JSON.stringify(outHeadless)}`);
    assert.equal(ws.msgs.filter((m) => m?.type === 'permission:request' && m.request?.toolUseID === idHeadless).length, 0);
  } finally {
    ws.close();
    await inst.stop();
  }
});

test('T19 [运行时·挂起切档收尾] MCP ask卡挂起期间切bypass/acceptEdits/auto/plan保留等待人工确认；切dontAsk或plan硬拒绝自动按拒绝收尾', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t19');
  const ws = await inst.openWs();
  try {
    await inst.api('PUT', '/api/mcp/demo/autoapprove', { on: true });
    const setPerms = await inst.api('PUT', '/api/settings/permissions', {
      permissions: { ask: ['mcp__demo__ping(repo:prod*)', 'Edit'] },
    });
    assert.equal(setPerms.status, 200, setPerms.text);

    // 场景 A：MCP ask 卡挂起期间切 bypassPermissions → acceptEdits → auto → plan（均应保留挂起），最后切 dontAsk 自动拒绝收尾
    const sidA = crypto.randomUUID();
    const idA = `toolu_t19_mcp_${uniq()}`;
    inst.writeScript('t19-mcp', [{ tool: { id: idA, name: 'mcp__demo__ping', input: { repo: 'prod-switch' } } }]);
    const cA = await inst.api('POST', '/api/chat', {
      sessionId: sidA,
      cwd: inst.ws,
      prompt: 'T19A R321_SCRIPT:t19-mcp',
      permissionMode: 'default',
    });
    assert.equal(cA.status, 200, cA.text);
    const sseA = inst.openSse(cA.body.pid);

    const cardA = (await ws.waitMsg((m) => m?.type === 'permission:request' && m.request?.toolUseID === idA, 15_000))?.request;
    assert.ok(cardA, '应弹出 MCP ask 挂起卡');

    for (const nextMode of ['bypassPermissions', 'acceptEdits', 'auto', 'plan']) {
      const sw = await inst.api('POST', '/api/chat/permission-mode', { sessionId: sidA, mode: nextMode });
      assert.equal(sw.status, 200, `切到 ${nextMode} 失败: ${sw.text}`);
      await sleep(250);
      const pend = await inst.getPendingPermissions();
      assert.ok(
        pend.some((p) => p.id === cardA.id),
        `切到 ${nextMode} 后 MCP ask 卡必须仍保留等待人工确认，绝不自动放行: ${JSON.stringify(pend)}`,
      );
      assert.equal(
        inst.readCliLogs().some((r) => r.kind === 'tool_outcome' && r.toolUseId === idA),
        false,
        `切到 ${nextMode} 期间工具不得被自动放行执行`,
      );
    }

    // 切到 dontAsk → 自动按拒绝收尾
    const swDont = await inst.api('POST', '/api/chat/permission-mode', { sessionId: sidA, mode: 'dontAsk' });
    assert.equal(swDont.status, 200, swDont.text);
    const resolvedA = await ws.waitMsg((m) => m?.type === 'permission:resolved' && m.id === cardA.id, 10_000);
    assert.ok(resolvedA, '切到 dontAsk 时挂起的 ask 卡应自动收尾');
    assert.ok(await sseA.waitEvent((e) => e && e.type === 'done', 15_000));
    sseA.close();
    const outA = inst.readCliLogs().find((r) => r.kind === 'tool_outcome' && r.toolUseId === idA);
    assert.ok(outA?.outcome.startsWith('denied_'), `切到 dontAsk 必须按拒绝收尾，实际=${JSON.stringify(outA)}`);

    // 场景 B：写文件 Edit 卡挂起期间切到 plan 模式（命中规划模式硬拒绝）→ 自动按拒绝收尾
    const sidB = crypto.randomUUID();
    const idB = `toolu_t19_edit_${uniq()}`;
    inst.writeScript('t19-edit', [
      { tool: { id: idB, name: 'Edit', input: { file_path: path.join(inst.ws, 'app.js'), old_string: 'x', new_string: 'y' } } },
    ]);
    const cB = await inst.api('POST', '/api/chat', {
      sessionId: sidB,
      cwd: inst.ws,
      prompt: 'T19B R321_SCRIPT:t19-edit',
      permissionMode: 'default',
    });
    assert.equal(cB.status, 200, cB.text);
    const sseB = inst.openSse(cB.body.pid);

    const cardB = (await ws.waitMsg((m) => m?.type === 'permission:request' && m.request?.toolUseID === idB, 15_000))?.request;
    assert.ok(cardB, 'default 下 Edit 应弹出确认卡');
    const swPlan = await inst.api('POST', '/api/chat/permission-mode', { sessionId: sidB, mode: 'plan' });
    assert.equal(swPlan.status, 200, swPlan.text);
    assert.ok(await ws.waitMsg((m) => m?.type === 'permission:resolved' && m.id === cardB.id, 10_000), '切到 plan 命中硬拒绝时挂起卡应自动按拒绝收尾');
    assert.ok(await sseB.waitEvent((e) => e && e.type === 'done', 15_000));
    sseB.close();
    const outB = inst.readCliLogs().find((r) => r.kind === 'tool_outcome' && r.toolUseId === idB);
    assert.ok(outB?.outcome.startsWith('denied_'), `切到 plan 硬拒绝必须按拒绝收尾，实际=${JSON.stringify(outB)}`);
  } finally {
    ws.close();
    await inst.stop();
  }
});
