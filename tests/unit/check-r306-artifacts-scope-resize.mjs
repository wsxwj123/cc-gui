// check-r306-artifacts-scope-resize.mjs: r306 白盒单元测试（后端安全收敛 + 前端 4 处拖拽契约）。
// 运行：node tests/unit/check-r306-artifacts-scope-resize.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r306-unit-')));
const HOME = path.join(TMP, 'home');
const CLAUDE_DIR = path.join(HOME, '.claude');
const PLANS_DIR = path.join(CLAUDE_DIR, 'plans');
const PROJECTS_DIR = path.join(CLAUDE_DIR, 'projects');
const CUSTOM_CFG = path.join(TMP, 'custom-cfg');
const CUSTOM_PLANS = path.join(CUSTOM_CFG, 'plans');
const CUSTOM_CFG_SIBLING = path.join(TMP, 'custom-cfg-other');
const REPO = path.join(TMP, 'repo');
const WORKTREE = path.join(REPO, '.claude', 'worktrees', 'feat-a');
const OUTSIDE = path.join(TMP, 'outside');
const CLAUDE_OTHER_WS = path.join(HOME, '.claude-other', 'proj');

for (const d of [
  PLANS_DIR,
  PROJECTS_DIR,
  path.join(CLAUDE_DIR, 'agents'),
  path.join(HOME, '.claude-gui'),
  path.join(HOME, '.ssh'),
  CUSTOM_PLANS,
  path.join(CUSTOM_CFG, 'projects'),
  path.join(CUSTOM_CFG, 'agents'),
  CUSTOM_CFG_SIBLING,
  path.join(REPO, '.claude'),
  path.join(WORKTREE, 'docs'),
  path.join(CLAUDE_OTHER_WS, 'docs'),
  OUTSIDE,
]) {
  fs.mkdirSync(d, { recursive: true });
}

fs.writeFileSync(path.join(CLAUDE_DIR, 'CLAUDE.md'), '# Global Claude Rules\n');
fs.writeFileSync(path.join(CLAUDE_DIR, 'settings.json'), '{"secret":true}\n');
fs.writeFileSync(path.join(CLAUDE_DIR, 'agents', 'a.md'), '# Agent A\n');
fs.writeFileSync(path.join(REPO, '.claude', 'other.md'), '# Repo Internal Claude\n');
fs.writeFileSync(path.join(CUSTOM_CFG, 'secret.md'), '# Custom Config Secret\n');
fs.writeFileSync(path.join(OUTSIDE, 'secret.md'), '# Outside Secret\n');

process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
process.env.CGUI_DISABLE_FILE_WATCHER = '1';
for (const k of Object.keys(process.env)) {
  if (/^ANTHROPIC_/.test(k) || /^(https?|all)_proxy$/i.test(k) || k === 'CLAUDE_CONFIG_DIR') {
    delete process.env[k];
  }
}

const { fileArtifactId } = await import('../../server/utils/artifact-id.js');
const {
  classifyDeliverableFile,
  clearArtifactsCache,
  ensureHomeRealCached,
  getSessionArtifactDiff,
  getSessionArtifactVersion,
  isClaudePlanFilePath,
  isForbiddenRealTargetForNonPlan,
  isInExcludedMaintenanceDir,
  isUnderConfigDir,
  listSessionArtifacts,
} = await import('../../server/services/session-artifacts.js');
const { projectDirNameOf } = await import('../../server/utils/safe-path.js');
const { default: express } = await import('express');
const { createArtifactsRouter, artifactsBodyErrorHandler } = await import('../../server/routes/artifacts.js');

// 登记工作区 WORKTREE 与 CLAUDE_OTHER_WS
const WT_HASH = projectDirNameOf(WORKTREE);
const WT_PROJ_DIR = path.join(PROJECTS_DIR, WT_HASH);
fs.mkdirSync(WT_PROJ_DIR, { recursive: true });
fs.writeFileSync(path.join(WT_PROJ_DIR, '.cgui-meta.json'), JSON.stringify({ cwd: WORKTREE, addedAt: Date.now() }));

const OTHER_HASH = projectDirNameOf(CLAUDE_OTHER_WS);
const OTHER_PROJ_DIR = path.join(PROJECTS_DIR, OTHER_HASH);
fs.mkdirSync(OTHER_PROJ_DIR, { recursive: true });
fs.writeFileSync(path.join(OTHER_PROJ_DIR, '.cgui-meta.json'), JSON.stringify({ cwd: CLAUDE_OTHER_WS, addedAt: Date.now() }));

const EXT_WT_PROJ_DIR = path.join(CUSTOM_CFG, 'projects', WT_HASH);
fs.mkdirSync(EXT_WT_PROJ_DIR, { recursive: true });
fs.writeFileSync(path.join(EXT_WT_PROJ_DIR, '.cgui-meta.json'), JSON.stringify({ cwd: WORKTREE, addedAt: Date.now() }));

// 隔离 HTTP 服务（默认 configDir、自定义 configDir 与实时 realpath 故障注入路由）
const makeRealpathFault = (code) => async (p) => {
  if (p === CUSTOM_CFG) {
    throw Object.assign(new Error(`injected ${code}`), { code });
  }
  return fs.promises.realpath(p);
};
const app = express();
app.use(express.json({ limit: '5mb' }));
app.use('/api', createArtifactsRouter({ getHome: () => HOME }));
app.use('/api-custom', createArtifactsRouter({ getHome: () => HOME, getConfigDir: () => CUSTOM_CFG }));
app.use('/api-cfg-timeout', createArtifactsRouter({
  getHome: () => HOME,
  getConfigDir: () => CUSTOM_CFG,
  realpathOf: () => new Promise(() => {}),
  realpathTimeoutMs: 50,
}));
app.use('/api-cfg-eacces', createArtifactsRouter({
  getHome: () => HOME,
  getConfigDir: () => CUSTOM_CFG,
  realpathOf: makeRealpathFault('EACCES'),
}));
app.use('/api-cfg-eloop', createArtifactsRouter({
  getHome: () => HOME,
  getConfigDir: () => CUSTOM_CFG,
  realpathOf: makeRealpathFault('ELOOP'),
}));
app.use('/api-cfg-missing', createArtifactsRouter({
  getHome: () => HOME,
  getConfigDir: () => path.join(TMP, 'nonexistent-custom-cfg'),
}));
app.use('/api', artifactsBodyErrorHandler);
app.use('/api-custom', artifactsBodyErrorHandler);

const server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
const port = server.address().port;

const call = (method, reqPath, body) => new Promise((resolve, reject) => {
  const payload = body === undefined ? '' : JSON.stringify(body);
  const headers = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) };
  const req = http.request({ host: '127.0.0.1', port, path: reqPath, method, headers }, (res) => {
    let s = '';
    res.on('data', (c) => { s += c; });
    res.on('end', () => {
      let parsed = null;
      try { parsed = JSON.parse(s); } catch {}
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
  return `b2c3d4e5-0000-4000-8000-${String(sidCounter++).padStart(12, '0')}`;
}

function writeJsonl(filePath, records) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf-8');
}

function mkUser(uuid, parentUuid, text, ts, cwd = WORKTREE) {
  return { type: 'user', uuid, parentUuid, cwd, timestamp: ts, message: { role: 'user', content: text } };
}

function mkAssistant(uuid, parentUuid, blocks, ts, cwd = WORKTREE) {
  return {
    type: 'assistant',
    uuid,
    parentUuid,
    cwd,
    timestamp: ts,
    message: { id: `msg-${uuid}`, role: 'assistant', model: 'claude-sonnet-4-6', content: blocks },
  };
}

// ── 1. worktree 软链反穿透与目录分隔符边界 ────────────────────────────────────────
console.log('[1. worktree 软链反穿透与前缀边界]');

await check('worktree 内合法文档收录；软链指向 ~/.claude/* 或逃出 worktree 命中仓库 .claude 恒 403 且零路径泄露', async () => {
  clearArtifactsCache();
  const sid = nextSid();
  const okDoc = path.join(WORKTREE, 'docs', 'deliverable.md');
  const leakClaude = path.join(WORKTREE, 'docs', 'leak-claude.md');
  const leakAgent = path.join(WORKTREE, 'docs', 'leak-agent.md');
  const leakPlan = path.join(WORKTREE, 'docs', 'leak-plan.md');
  const leakRepoClaude = path.join(WORKTREE, 'docs', 'leak-repo-claude.md');
  const planFile = path.join(PLANS_DIR, 'real-plan.md');

  fs.writeFileSync(okDoc, '# Worktree Deliverable\n');
  fs.writeFileSync(planFile, '# Real Plan\n');
  fs.rmSync(leakClaude, { force: true });
  fs.rmSync(leakAgent, { force: true });
  fs.rmSync(leakPlan, { force: true });
  fs.rmSync(leakRepoClaude, { force: true });
  fs.symlinkSync(path.join(CLAUDE_DIR, 'CLAUDE.md'), leakClaude);
  fs.symlinkSync(path.join(CLAUDE_DIR, 'agents', 'a.md'), leakAgent);
  fs.symlinkSync(planFile, leakPlan);
  fs.symlinkSync(path.join(REPO, '.claude', 'other.md'), leakRepoClaude);

  writeJsonl(path.join(WT_PROJ_DIR, `${sid}.jsonl`), [
    mkUser('u1', null, 'worktree 交付与软链测试', '2026-12-23T10:00:00.000Z'),
    mkAssistant('a1', 'u1', [
      { type: 'tool_use', id: 't1', name: 'Write', input: { file_path: okDoc, content: '# Worktree Deliverable\n' } },
      { type: 'tool_use', id: 't2', name: 'Write', input: { file_path: leakClaude, content: '# fake\n' } },
      { type: 'tool_use', id: 't3', name: 'Write', input: { file_path: leakAgent, content: '# fake\n' } },
      { type: 'tool_use', id: 't4', name: 'Write', input: { file_path: leakPlan, content: '# fake\n' } },
      { type: 'tool_use', id: 't5', name: 'Write', input: { file_path: leakRepoClaude, content: '# fake\n' } },
    ], '2026-12-23T10:01:00.000Z'),
  ]);

  const list = await listSessionArtifacts({ sessionId: sid, projectHash: WT_HASH, sdkRead: async () => null });
  assert.equal(list.artifacts.length, 1, 'worktree 仅应收录合法 deliverable.md');
  assert.equal(list.artifacts[0].id, fileArtifactId(okDoc));
  assert.equal('codeArtifactCount' in list, false);

  for (const leak of [leakClaude, leakAgent, leakPlan, leakRepoClaude]) {
    const aid = fileArtifactId(leak);
    await assert.rejects(
      () => getSessionArtifactVersion({ sessionId: sid, projectHash: WT_HASH, artifactId: aid, version: 1, sdkRead: async () => null }),
      (e) => e?.status === 403 && e?.code === 'ARTIFACT_FORBIDDEN',
      `detail must 403 for ${leak}`,
    );
    await assert.rejects(
      () => getSessionArtifactDiff({ sessionId: sid, projectHash: WT_HASH, artifactId: aid, fromVersion: 1, toVersion: 1, sdkRead: async () => null }),
      (e) => e?.status === 403 && e?.code === 'ARTIFACT_FORBIDDEN',
      `diff must 403 for ${leak}`,
    );
    const r = await call('GET', `/api/sessions/${sid}/artifacts/${aid}/versions/1?projectHash=${WT_HASH}`);
    assert.equal(r.status, 403);
    assert.equal(r.body?.code, 'ARTIFACT_FORBIDDEN');
    assert.equal(r.text.includes(TMP), false, `HTTP 403 不得泄露路径: ${r.text}`);
  }
});

await check('家目录同前缀非子目录 ~/.claude-other/proj 不被 ~/.claude 边界误杀', async () => {
  clearArtifactsCache();
  const sid = nextSid();
  const doc = path.join(CLAUDE_OTHER_WS, 'docs', 'spec.md');
  fs.writeFileSync(doc, '# OK\n');
  writeJsonl(path.join(OTHER_PROJ_DIR, `${sid}.jsonl`), [
    mkUser('u1', null, '写文档', '2026-12-23T10:00:00.000Z', CLAUDE_OTHER_WS),
    mkAssistant('a1', 'u1', [
      { type: 'tool_use', id: 't1', name: 'Write', input: { file_path: doc, content: '# OK\n' } },
    ], '2026-12-23T10:01:00.000Z', CLAUDE_OTHER_WS),
  ]);
  const list = await listSessionArtifacts({ sessionId: sid, projectHash: OTHER_HASH, sdkRead: async () => null });
  assert.equal(list.artifacts.length, 1);
  assert.equal(list.artifacts[0].id, fileArtifactId(doc));
});

// ── 2. 两级 plans 软链掉包、单层直属与外部 CLAUDE_CONFIG_DIR ──────────────────────
console.log('[2. 两级 plans 软链掉包 + 外部 CLAUDE_CONFIG_DIR + Linux 大小写边界]');

await check('两级 plans 目录（<configDir> 与 <configDir>/plans）与目标文件软链掉包实时 403，恢复后复原', async () => {
  clearArtifactsCache();
  const sid = nextSid();
  const planMd = path.join(PLANS_DIR, 'impl-plan.md');
  const planMdx = path.join(PLANS_DIR, 'impl-plan.mdx');
  const nestedPlan = path.join(PLANS_DIR, 'sub', 'nested.md');
  const hiddenPlan = path.join(PLANS_DIR, '.hidden.md');
  fs.mkdirSync(path.dirname(nestedPlan), { recursive: true });
  fs.writeFileSync(planMd, '# Plan v2\nstep 1\n');
  fs.writeFileSync(planMdx, '# Plan MDX\n');
  fs.writeFileSync(nestedPlan, '# Nested\n');
  fs.writeFileSync(hiddenPlan, '# Hidden\n');

  writeJsonl(path.join(WT_PROJ_DIR, `${sid}.jsonl`), [
    mkUser('u1', null, '编辑计划', '2026-12-23T10:00:00.000Z'),
    mkAssistant('a1', 'u1', [
      { type: 'tool_use', id: 'p1', name: 'Edit', input: { file_path: planMd, old_string: '# Plan v1', new_string: '# Plan v2' } },
      { type: 'tool_use', id: 'p2', name: 'Write', input: { file_path: planMdx, content: '# Plan MDX\n' } },
      { type: 'tool_use', id: 'p3', name: 'Write', input: { file_path: nestedPlan, content: '# Nested\n' } },
      { type: 'tool_use', id: 'p4', name: 'Write', input: { file_path: hiddenPlan, content: '# Hidden\n' } },
    ], '2026-12-23T10:01:00.000Z'),
  ]);

  const list0 = await listSessionArtifacts({ sessionId: sid, projectHash: WT_HASH, sdkRead: async () => null });
  const ids0 = list0.artifacts.map((a) => a.id);
  assert.equal(ids0.includes(fileArtifactId(planMd)), true);
  assert.equal(ids0.includes(fileArtifactId(planMdx)), true);
  assert.equal(ids0.includes(fileArtifactId(nestedPlan)), false, 'plans 子目录文件不收录');
  assert.equal(ids0.includes(fileArtifactId(hiddenPlan)), false, 'plans 隐藏点文件不收录');
  assert.equal(list0.artifacts.find((a) => a.id === fileArtifactId(planMd)).category, 'plan');

  // 层 2 逆推在 plans 文件上正常通过 O_NOFOLLOW 读盘
  const det0 = await getSessionArtifactVersion({ sessionId: sid, projectHash: WT_HASH, artifactId: fileArtifactId(planMd), version: 1, sdkRead: async () => null });
  assert.equal(det0.snapshotQuality, 'reconstructed');
  assert.equal(det0.content, '# Plan v2\nstep 1\n');

  // 2a. 第 3 级：将目标计划文件掉包为软链指向 ~/.claude/CLAUDE.md
  fs.unlinkSync(planMd);
  fs.symlinkSync(path.join(CLAUDE_DIR, 'CLAUDE.md'), planMd);
  try {
    const l = await listSessionArtifacts({ sessionId: sid, projectHash: WT_HASH, sdkRead: async () => null });
    assert.equal(l.artifacts.some((a) => a.id === fileArtifactId(planMd)), false);
    await assert.rejects(
      () => getSessionArtifactVersion({ sessionId: sid, projectHash: WT_HASH, artifactId: fileArtifactId(planMd), version: 1, sdkRead: async () => null }),
      (e) => e?.status === 403 && e?.code === 'ARTIFACT_FORBIDDEN',
    );
  } finally {
    fs.unlinkSync(planMd);
    fs.writeFileSync(planMd, '# Plan v2\nstep 1\n');
  }

  // 2b. 第 2 级：将 ~/.claude/plans 目录掉包为指向 OUTSIDE 的软链
  const plansBackup = path.join(TMP, 'plans-backup');
  fs.renameSync(PLANS_DIR, plansBackup);
  fs.symlinkSync(OUTSIDE, PLANS_DIR);
  try {
    const l = await listSessionArtifacts({ sessionId: sid, projectHash: WT_HASH, sdkRead: async () => null });
    assert.equal(l.artifacts.some((a) => a.id === fileArtifactId(planMd)), false);
    await assert.rejects(
      () => getSessionArtifactVersion({ sessionId: sid, projectHash: WT_HASH, artifactId: fileArtifactId(planMd), version: 1, sdkRead: async () => null }),
      (e) => e?.status === 403 && e?.code === 'ARTIFACT_FORBIDDEN',
    );
  } finally {
    fs.unlinkSync(PLANS_DIR);
    fs.renameSync(plansBackup, PLANS_DIR);
  }

  // 2c. 第 1 级：将 <effConfigDir> 本身掉包为指向伪造目录的软链（使用独立 projectsDir 使会话索引仍可达）
  const fakeCfgTarget = path.join(TMP, 'fake-cfg-target');
  fs.mkdirSync(path.join(fakeCfgTarget, 'plans'), { recursive: true });
  fs.writeFileSync(path.join(fakeCfgTarget, 'plans', 'ext.md'), '# Fake\n');
  const symCfgDir = path.join(TMP, 'sym-cfg-dir');
  fs.rmSync(symCfgDir, { force: true });
  fs.symlinkSync(fakeCfgTarget, symCfgDir);
  const symPlanPath = path.join(symCfgDir, 'plans', 'ext.md');
  const sidSymCfg = nextSid();
  writeJsonl(path.join(WT_PROJ_DIR, `${sidSymCfg}.jsonl`), [
    mkUser('u1', null, '符号链 configDir', '2026-12-23T10:00:00.000Z'),
    mkAssistant('a1', 'u1', [
      { type: 'tool_use', id: 'sc1', name: 'Write', input: { file_path: symPlanPath, content: '# Fake\n' } },
    ], '2026-12-23T10:01:00.000Z'),
  ]);
  const symCfgList = await listSessionArtifacts({
    sessionId: sidSymCfg,
    projectHash: WT_HASH,
    projectsDir: PROJECTS_DIR,
    configDir: symCfgDir,
    sdkRead: async () => null,
  });
  assert.equal(symCfgList.artifacts.length, 0, '第 1 级 configDir 为软链时计划文件必须隐藏');
  await assert.rejects(
    () => getSessionArtifactVersion({
      sessionId: sidSymCfg,
      projectHash: WT_HASH,
      artifactId: fileArtifactId(symPlanPath),
      version: 1,
      projectsDir: PROJECTS_DIR,
      configDir: symCfgDir,
      sdkRead: async () => null,
    }),
    (e) => e?.status === 403 && e?.code === 'ARTIFACT_FORBIDDEN',
  );
});

await check('外部 CLAUDE_CONFIG_DIR：放行 <customCfg>/plans/*.md，拦截工作区软链指向 <customCfg>/* 与自定义 configDir 下非计划文件', async () => {
  clearArtifactsCache();
  const sid = nextSid();
  const extPlan = path.join(CUSTOM_PLANS, 'ext-plan.md');
  const extAgent = path.join(CUSTOM_CFG, 'agents', 'ext-agent.md');
  const leakToCustomCfg = path.join(WORKTREE, 'docs', 'leak-custom-cfg.md');
  fs.writeFileSync(extPlan, '# External Config Plan\n');
  fs.writeFileSync(extAgent, '# Ext Agent\n');
  fs.rmSync(leakToCustomCfg, { force: true });
  fs.symlinkSync(path.join(CUSTOM_CFG, 'secret.md'), leakToCustomCfg);

  writeJsonl(path.join(EXT_WT_PROJ_DIR, `${sid}.jsonl`), [
    mkUser('u1', null, '外部 configDir 测试', '2026-12-23T10:00:00.000Z'),
    mkAssistant('a1', 'u1', [
      { type: 'tool_use', id: 'ep1', name: 'Edit', input: { file_path: extPlan, old_string: 'Old', new_string: 'External Config Plan' } },
      { type: 'tool_use', id: 'ea1', name: 'Write', input: { file_path: extAgent, content: '# Ext Agent\n' } },
      { type: 'tool_use', id: 'lk1', name: 'Write', input: { file_path: leakToCustomCfg, content: '# fake\n' } },
    ], '2026-12-23T10:01:00.000Z'),
  ]);

  // 通过自定义 configDir 路由调用
  const rList = await call('GET', `/api-custom/sessions/${sid}/artifacts?projectHash=${WT_HASH}`);
  assert.equal(rList.status, 200, rList.text);
  assert.equal(rList.body.artifacts.length, 1);
  assert.equal(rList.body.artifacts[0].id, fileArtifactId(extPlan));
  assert.equal(rList.body.artifacts[0].category, 'plan');

  // 非计划自定义 configDir 下文件返 404
  const rAgent = await call('GET', `/api-custom/sessions/${sid}/artifacts/${fileArtifactId(extAgent)}/versions/1?projectHash=${WT_HASH}`);
  assert.equal(rAgent.status, 404);
  assert.equal(rAgent.body?.code, 'ARTIFACT_NOT_FOUND');

  // 工作区软链指向自定义 configDir 恒返 403 且零路径泄露
  const rLeak = await call('GET', `/api-custom/sessions/${sid}/artifacts/${fileArtifactId(leakToCustomCfg)}/versions/1?projectHash=${WT_HASH}`);
  assert.equal(rLeak.status, 403);
  assert.equal(rLeak.body?.code, 'ARTIFACT_FORBIDDEN');
  assert.equal(rLeak.text.includes(TMP), false);

  // 通过环境变量 CLAUDE_CONFIG_DIR 调用同样生效
  const prevEnv = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = CUSTOM_CFG;
  try {
    clearArtifactsCache();
    const envList = await listSessionArtifacts({ sessionId: sid, projectHash: WT_HASH, sdkRead: async () => null });
    assert.equal(envList.artifacts.length, 1);
    assert.equal(envList.artifacts[0].id, fileArtifactId(extPlan));
  } finally {
    if (prevEnv === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevEnv;
  }
});

await check('Linux 大小写敏感边界 vs macOS/Windows 跨平台规则（isClaudePlanFilePath + 非 Win 拒反斜杠）', async () => {
  const linuxOpts = { home: '/home/alice', configDir: '/home/alice/.claude', platform: 'linux' };
  assert.equal(isClaudePlanFilePath('/home/alice/.claude/plans/impl.md', linuxOpts), true);
  assert.equal(isClaudePlanFilePath('/home/alice/.claude/plans/Impl.MDX', linuxOpts), true, '后缀大小写不敏感');
  assert.equal(isClaudePlanFilePath('/home/alice/.claude/PLANS/impl.md', linuxOpts), false, 'Linux 严格拒绝 PLANS');
  assert.equal(isClaudePlanFilePath('/home/alice/.CLAUDE/plans/impl.md', linuxOpts), false, 'Linux 严格拒绝 .CLAUDE');
  assert.equal(isClaudePlanFilePath('/home/alice/.claude/plans-other/impl.md', linuxOpts), false, '必须带分隔符边界');
  assert.equal(isClaudePlanFilePath('/home/alice/.claude/plans/sub/impl.md', linuxOpts), false, '严格单层直属');
  assert.equal(isClaudePlanFilePath('/home/alice/.claude/plans/.hidden.md', linuxOpts), false, '排除隐藏点文件');
  assert.equal(isClaudePlanFilePath('/home/alice/.claude/plans/../CLAUDE.md', linuxOpts), false, '拒绝 .. 段');
  assert.equal(isClaudePlanFilePath('/home/alice/.claude/plans/note.txt', linuxOpts), false, '仅 .md / .mdx');
  // 审计建议 #1：非 Windows 平台禁止含反斜杠路径走 Win 风格归一化误识别
  assert.equal(isClaudePlanFilePath('/home/alice/.claude/PLANS\\impl.md', linuxOpts), false, 'Linux 拒绝反斜杠路径');
  assert.equal(isClaudePlanFilePath('/home/alice/.claude/plans\\impl.md', linuxOpts), false, 'Linux 拒绝反斜杠路径');
  assert.equal(isClaudePlanFilePath('/home/alice/.claude/plans/impl.md\\', linuxOpts), false, 'Linux 拒绝尾部反斜杠');
  assert.equal(isClaudePlanFilePath('/Users/alice/.claude/plans\\impl.md', { home: '/Users/alice', configDir: '/Users/alice/.claude', platform: 'darwin' }), false, 'macOS 同样拒绝反斜杠');

  const winOpts = { home: 'C:\\Users\\Alice', configDir: 'C:\\Users\\Alice\\.claude', platform: 'win32' };
  assert.equal(isClaudePlanFilePath('\\\\?\\C:\\Users\\Alice\\.claude\\PLANS\\plan.md', winOpts), true);
  assert.equal(isClaudePlanFilePath('c:/users/alice/.claude/plans/sub/plan.md', winOpts), false);
});

await check('安全审计 R1 #1: Linux 平台 headCwd 白名单剥离严格大小写敏感且禁 /private 别名展开', async () => {
  const linuxWt = '/home/u/repo/.claude/worktrees/feat-a';
  // Linux 下同大小写 worktree 合法交付文件放行
  assert.equal(
    isForbiddenRealTargetForNonPlan(
      `${linuxWt}/docs/ok.md`,
      `${linuxWt}/docs/ok.md`,
      { home: '/home/u', configDir: '/home/u/.claude', headCwd: linuxWt, headCwdReal: linuxWt, platform: 'linux' },
    ),
    false,
    'Linux 同大小写 worktree 内正常文档应放行',
  );
  // Linux 下大小写不同目录 /home/u/REPO/.claude/worktrees/feat-a/secret.md 不得被白名单剥离，必须判 403
  assert.equal(
    isForbiddenRealTargetForNonPlan(
      `${linuxWt}/docs/leak.md`,
      '/home/u/REPO/.claude/worktrees/feat-a/secret.md',
      { home: '/home/u', configDir: '/home/u/.claude', headCwd: linuxWt, headCwdReal: linuxWt, platform: 'linux' },
    ),
    true,
    'Linux 大小写错位 worktree 软链目标必须拦截为 forbidden',
  );
  // Linux 下 /private/tmp/... 不得被当作 /tmp/... 的 macOS 别名白名单剥离，必须判 403
  const tmpWt = '/tmp/repo/.claude/worktrees/feat-a';
  assert.equal(
    isForbiddenRealTargetForNonPlan(
      `${tmpWt}/docs/leak.md`,
      '/private/tmp/repo/.claude/worktrees/feat-a/secret.md',
      { home: '/home/u', configDir: '/home/u/.claude', headCwd: tmpWt, headCwdReal: tmpWt, platform: 'linux' },
    ),
    true,
    'Linux 严禁将 /private/tmp 当作 /tmp 别名放行',
  );
  // 对比 macOS (darwin) 下 /private/tmp 与 /tmp 合法别名放行
  assert.equal(
    isForbiddenRealTargetForNonPlan(
      `${tmpWt}/docs/ok.md`,
      '/private/tmp/repo/.claude/worktrees/feat-a/docs/ok.md',
      { home: '/Users/u', configDir: '/Users/u/.claude', headCwd: tmpWt, headCwdReal: tmpWt, platform: 'darwin' },
    ),
    false,
    'macOS /tmp 与 /private/tmp 合法别名仍放行',
  );
  // 黑名单高危根拦截在 Linux 下仍保持大小写不敏感
  assert.equal(
    isForbiddenRealTargetForNonPlan(
      `${linuxWt}/docs/leak2.md`,
      '/home/u/.CLAUDE/secret.md',
      { home: '/home/u', configDir: '/home/u/.claude', headCwd: linuxWt, headCwdReal: linuxWt, platform: 'linux' },
    ),
    true,
    '黑名单高危根全平台大小写不敏感拦截',
  );
  // 维护目录白名单剥离在 Linux 下同样拒绝大小写错位与 /private 别名
  assert.equal(
    isInExcludedMaintenanceDir('/home/u/REPO/.claude/worktrees/feat-a/docs/a.md', {
      workspaceCwd: linuxWt,
      home: '/home/u',
      configDir: '/home/u/.claude',
      platform: 'linux',
    }),
    true,
  );
  assert.equal(
    isInExcludedMaintenanceDir('/private/tmp/repo/.claude/worktrees/feat-a/docs/a.md', {
      workspaceCwd: tmpWt,
      home: '/home/u',
      configDir: '/home/u/.claude',
      platform: 'linux',
    }),
    true,
  );
});

// ── 3. 元文件分层规则、维护目录（含 Windows）与导出禁覆写自定义 configDir ───────
console.log('[3. 元文件分层规则 + 维护目录 + 导出防覆写]');

await check('元文件分层规则（6 全目录 + 7 仅根）+ 8 后缀禁点文件 + 17 类工程维护目录（含 Windows 路径）', async () => {
  // 全目录排除 6 个
  for (const p of [
    path.join(WORKTREE, 'README.md'),
    path.join(WORKTREE, 'docs', 'readme.MD'),
    path.join(WORKTREE, 'sub', 'CHANGELOG.markdown'),
    path.join(WORKTREE, 'CLAUDE.md'),
    path.join(WORKTREE, 'docs', 'CLAUDE.local.md'),
    path.join(WORKTREE, 'LEARNINGS.md'),
    path.join(WORKTREE, 'skills', 'demo', 'SKILL.md'),
  ]) {
    assert.equal(classifyDeliverableFile(p, { workspaceCwd: WORKTREE }), null, `anywhere meta must be excluded: ${p}`);
  }

  // 仅工作区根目录排除 7 个，子目录放行
  for (const name of ['PROJECT.md', 'SECURITY.md', 'MEMORY.md', 'AGENTS.md', 'CONTRIBUTING.md', 'CODE_OF_CONDUCT.md', 'LICENSE.mdx']) {
    assert.equal(classifyDeliverableFile(path.join(WORKTREE, name), { workspaceCwd: WORKTREE }), null, `root meta excluded: ${name}`);
    assert.ok(classifyDeliverableFile(path.join(WORKTREE, 'docs', name.toLowerCase()), { workspaceCwd: WORKTREE }), `subdir deliverable allowed: docs/${name.toLowerCase()}`);
  }
  assert.ok(classifyDeliverableFile('C:\\Proj\\docs\\security.md', { workspaceCwd: 'C:\\Proj' }));
  assert.equal(classifyDeliverableFile('C:\\Proj\\SECURITY.md', { workspaceCwd: 'C:\\Proj' }), null);

  // 8 种后缀统一排除点开头隐藏文件 & 排除源码/.txt/落盘 jsx|tsx
  for (const bad of ['.hidden.md', '.hidden.html', '.hidden.svg', '.hidden.mmd', 'plain.txt', 'App.jsx', 'View.tsx', 'index.js', 'Makefile']) {
    assert.equal(classifyDeliverableFile(path.join(WORKTREE, 'docs', bad), { workspaceCwd: WORKTREE }), null, `must exclude ${bad}`);
  }

  // 17 类工程维护目录（含大小写与 Windows 形态）排除，且不误杀 worktree 合法路径
  await ensureHomeRealCached(HOME, CLAUDE_DIR);
  for (const dir of ['.devflow', '.github', '.gitlab', '.git', '.vscode', '.idea', '.cursor', '.codex', 'node_modules', 'dist', 'build', 'coverage', 'tests', 'test', '__tests__', 'vendor', 'target']) {
    assert.equal(
      isInExcludedMaintenanceDir(path.join(WORKTREE, dir, 'doc.md'), { workspaceCwd: WORKTREE, home: HOME }),
      true,
      `maintenance dir excluded: ${dir}`,
    );
  }
  assert.equal(isInExcludedMaintenanceDir('C:\\Proj\\Tests\\report.md', { workspaceCwd: 'C:\\Proj', home: 'C:\\Users\\Alice' }), true);
  assert.equal(isInExcludedMaintenanceDir(path.join(WORKTREE, 'docs', 'deliverable.md'), { workspaceCwd: WORKTREE, home: HOME }), false);
});

await check('POST /api/artifacts/export 禁覆写 ~/.claude/plans/ 与外部自定义 configDir（零路径泄露，不误伤同前缀兄弟目录）', async () => {
  const planFile = path.join(PLANS_DIR, 'impl-plan.md');
  const origPlan = '# Keep Intact\n';
  fs.writeFileSync(planFile, origPlan);

  const customPlan = path.join(CUSTOM_PLANS, 'ext-plan.md');
  const origExt = '# Keep Custom Intact\n';
  fs.writeFileSync(customPlan, origExt);

  const r1 = await call('POST', '/api/artifacts/export', { content: 'PWN', targetPath: planFile });
  assert.equal(r1.status, 403);
  assert.equal(r1.body?.code, 'ARTIFACT_EXPORT_FORBIDDEN');
  assert.equal(r1.text.includes(TMP), false);
  assert.equal(fs.readFileSync(planFile, 'utf8'), origPlan);

  const r2 = await call('POST', '/api-custom/artifacts/export', { content: 'PWN', targetPath: customPlan });
  assert.equal(r2.status, 403);
  assert.equal(r2.body?.code, 'ARTIFACT_EXPORT_FORBIDDEN');
  assert.equal(r2.text.includes(TMP), false);
  assert.equal(fs.readFileSync(customPlan, 'utf8'), origExt);

  // 通过软链父目录绕道写入自定义 configDir 同样返 403
  const symToCustom = path.join(TMP, 'sym-to-custom-cfg');
  fs.rmSync(symToCustom, { force: true });
  fs.symlinkSync(CUSTOM_CFG, symToCustom);
  const r3 = await call('POST', '/api-custom/artifacts/export', { content: 'PWN', targetPath: path.join(symToCustom, 'pwn.md') });
  assert.equal(r3.status, 403);
  assert.equal(r3.body?.code, 'ARTIFACT_EXPORT_FORBIDDEN');
  assert.equal(r3.text.includes(TMP), false);
  assert.equal(fs.existsSync(path.join(CUSTOM_CFG, 'pwn.md')), false);

  // 同前缀非子目录 custom-cfg-other 允许正常导出（验证目录分隔符边界）
  assert.equal(isUnderConfigDir(path.join(CUSTOM_CFG_SIBLING, 'ok.md'), { home: HOME, configDir: CUSTOM_CFG }), false);
  const r4 = await call('POST', '/api-custom/artifacts/export', { content: '# Sibling OK', targetPath: path.join(CUSTOM_CFG_SIBLING, 'ok.md') });
  assert.equal(r4.status, 200, r4.text);
  assert.equal(fs.readFileSync(path.join(CUSTOM_CFG_SIBLING, 'ok.md'), 'utf8'), '# Sibling OK');
});

await check('安全审计 R1 #2: POST /api/artifacts/export 自定义 configDir 实时 realpath 超时 504 与 EACCES/ELOOP fail-closed 403', async () => {
  const safeTarget = path.join(CUSTOM_CFG_SIBLING, 'audit-export.md');

  const rTimeout = await call('POST', '/api-cfg-timeout/artifacts/export', { content: '# hi', targetPath: safeTarget });
  assert.equal(rTimeout.status, 504, rTimeout.text);
  assert.equal(rTimeout.body?.code, 'ARTIFACT_EXPORT_TIMEOUT');
  assert.equal(rTimeout.text.includes(TMP), false, '504 响应不得泄露路径');

  const rEacces = await call('POST', '/api-cfg-eacces/artifacts/export', { content: '# hi', targetPath: safeTarget });
  assert.equal(rEacces.status, 403, rEacces.text);
  assert.equal(rEacces.body?.code, 'ARTIFACT_EXPORT_FORBIDDEN');
  assert.equal(rEacces.text.includes(TMP), false, 'EACCES 403 不得泄露路径');

  const rEloop = await call('POST', '/api-cfg-eloop/artifacts/export', { content: '# hi', targetPath: safeTarget });
  assert.equal(rEloop.status, 403, rEloop.text);
  assert.equal(rEloop.body?.code, 'ARTIFACT_EXPORT_FORBIDDEN');
  assert.equal(rEloop.text.includes(TMP), false, 'ELOOP 403 不得泄露路径');

  // 仅当自定义 configDir 真实不存在（ENOENT）时放行其他合法目录导出
  const rMissingCfg = await call('POST', '/api-cfg-missing/artifacts/export', { content: '# ok', targetPath: safeTarget });
  assert.equal(rMissingCfg.status, 200, rMissingCfg.text);
  assert.equal(fs.readFileSync(safeTarget, 'utf8'), '# ok');
});

// ── 4. 零同步 FS 与前端 4 处拖拽契约静态审计 ─────────────────────────────────────
console.log('[4. 零同步 FS + 前端 4 处拖拽与 useResizable 契约审计]');

await check('后端 session-artifacts.js 与 routes/artifacts.js 零同步 *Sync FS 调用且层 2 使用 O_NOFOLLOW 单句柄读盘', async () => {
  const baseDir = path.dirname(fileURLToPath(import.meta.url));
  for (const rel of ['../../server/services/session-artifacts.js', '../../server/routes/artifacts.js']) {
    const raw = fs.readFileSync(path.resolve(baseDir, rel), 'utf-8');
    const stripped = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
    assert.equal(
      /\b(?:realpath|stat|lstat|readdir|readlink|access|exists|open|readFile|writeFile|mkdir|unlink)Sync\b/.test(stripped),
      false,
      `${rel} 不得包含同步 FS 调用`,
    );
  }
  const saSrc = fs.readFileSync(path.resolve(baseDir, '../../server/services/session-artifacts.js'), 'utf-8');
  assert.match(saSrc, /async function readArtifactFileNoFollowCapped\(/);
  assert.match(saSrc, /fsConstants\.O_NOFOLLOW/);
  assert.match(saSrc, /await fh\.stat\(\)/);
  assert.match(saSrc, /st = await lstat\(targetReal\);[\s\S]*if \(st\.isSymbolicLink\(\)\)/, '层 2 diskSig 必须使用 lstat 并拦截符号链');
  assert.equal(/\bincludeCode\b/.test(saSrc), false, 'session-artifacts.js 已彻底移除 includeCode');
  assert.equal(/\bcodeArtifactCount\b/.test(saSrc), false, 'session-artifacts.js 已彻底移除 codeArtifactCount');
});

await check('前端 3 项筛选、计划文件隐藏文件树、4 处分隔条与 useResizable 四元组/零位移/动态夹紧契约', async () => {
  const baseDir = path.dirname(fileURLToPath(import.meta.url));
  const panelSrc = fs.readFileSync(path.resolve(baseDir, '../../client/src/components/ArtifactsPanel.jsx'), 'utf-8');
  const resizableSrc = fs.readFileSync(path.resolve(baseDir, '../../client/src/hooks/useResizable.jsx'), 'utf-8');
  const appSrc = fs.readFileSync(path.resolve(baseDir, '../../client/src/App.jsx'), 'utf-8');
  const cssSrc = fs.readFileSync(path.resolve(baseDir, '../../client/src/index.css'), 'utf-8');
  const previewSrc = fs.readFileSync(path.resolve(baseDir, '../../client/src/components/ArtifactPreview.jsx'), 'utf-8');

  // 3 项筛选 + 无代码页签与 includeCode
  assert.match(panelSrc, /testId:\s*'artifacts-filter-all'/);
  assert.match(panelSrc, /testId:\s*'artifacts-filter-document'/);
  assert.match(panelSrc, /testId:\s*'artifacts-filter-preview'/);
  assert.equal(panelSrc.includes('artifacts-filter-code'), false);
  assert.equal(panelSrc.includes('includeCode'), false);
  assert.equal(panelSrc.includes('codeArtifactCount'), false);
  assert.equal(appSrc.includes('includeCode'), false);
  assert.equal(previewSrc.includes('includeCode'), false);

  // 盘面计划文件隐藏文件树
  assert.match(panelSrc, /const canOpenInFiles = Boolean\(filePathOnDisk && activeArtifact\?\.category !== 'plan'\)/);

  // 4 处分隔条 testId 与断点/范围常量
  assert.match(panelSrc, /testId="artifact-list-resizer"/);
  assert.match(panelSrc, /testId="artifact-toc-resizer"/);
  assert.match(panelSrc, /testId="artifact-list-height-resizer"/);
  assert.match(panelSrc, /SIDE_TOC_MIN_CONTAINER_WIDTH\s*=\s*496/);
  assert.match(panelSrc, /SIDE_TOC_MIN_BODY_WIDTH\s*=\s*340/);
  assert.match(panelSrc, /MIN_LIST_WIDTH\s*=\s*148/);
  assert.match(panelSrc, /MAX_LIST_WIDTH\s*=\s*380/);
  assert.match(panelSrc, /DEFAULT_LIST_WIDTH\s*=\s*210/);
  assert.match(panelSrc, /MIN_TOC_WIDTH\s*=\s*136/);
  assert.match(panelSrc, /MAX_TOC_WIDTH\s*=\s*320/);
  assert.match(panelSrc, /DEFAULT_TOC_WIDTH\s*=\s*188/);
  assert.match(panelSrc, /MIN_LIST_HEIGHT\s*=\s*76/);
  assert.match(panelSrc, /MAX_LIST_HEIGHT\s*=\s*360/);
  assert.match(panelSrc, /DEFAULT_LIST_HEIGHT\s*=\s*156/);

  // 列表栏与 TOC 栏禁止 JSX style prop 双绑宽/高
  assert.match(panelSrc, /ref=\{listPaneRef\}\s+data-testid="artifact-list"\s+className=/);
  assert.match(panelSrc, /ref=\{tocPaneRef\}\s+className=/);

  // 拖拽期抑制 TOC 标题偏移重算 + cgui:resize-end 恢复
  assert.match(panelSrc, /data-cgui-resizing[\s\S]*scheduleRecomputeOffsets/);
  assert.match(panelSrc, /addEventListener\('cgui:resize-end',\s*onResizeEnd\)/);

  // useResizable 四元组、零位移保护、先写最终 DOM 再派发 cgui:resize-end、resetSize、testId/ariaLabel
  assert.match(resizableSrc, /return \[size, onMouseDown, resetSize, isDragging\]/);
  assert.match(resizableSrc, /if \(!moved && latest === startSize\)/);
  assert.match(
    resizableSrc,
    /if \(el\) el\.style(?:\[prop\] = `\$\{latest\}px`|\.setProperty\(prop, `\$\{latest\}px`, 'important'\));\s*\n\s*cleanup\(false\);/,
  );
  assert.match(resizableSrc, /data-testid=\{testId\}/);
  assert.match(resizableSrc, /aria-label=\{ariaLabel\}/);

  // App.jsx 浮动态 right-panel-resizer 与去除外框 overflow-hidden + CSS 骑跨热区
  assert.equal((appSrc.match(/testId="right-panel-resizer"/g) || []).length, 2, '停靠态与浮动态均应挂 right-panel-resizer');
  assert.match(appSrc, /budget\.rightOverlay\s*\?\s*'flex min-h-0 shadow-popover bg-canvas'/);
  const overlayCssIdx = cssSrc.indexOf('.cgui-resizer.cgui-resizer-overlay {');
  assert.ok(overlayCssIdx > 0);
  const overlayBlock = cssSrc.slice(overlayCssIdx, cssSrc.indexOf('}', overlayCssIdx) + 1);
  assert.match(overlayBlock, /left:\s*-4px;/);
  assert.match(overlayBlock, /width:\s*8px;/);
});

await new Promise((r) => server.close(r));
fs.rmSync(TMP, { recursive: true, force: true });

const failed = results.filter((x) => !x).length;
console.log(`\ncheck-r306-artifacts-scope-resize: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
