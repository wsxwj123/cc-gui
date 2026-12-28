#!/usr/bin/env node
// r316-automode-denial-card 白盒单元测试
// 覆盖：参数指纹与 RFC 8785 规范化、6 类禁持久化红线（含 classifyAllShell 三层合并与 Fail-Closed、
// 跨平台大小写/分隔符归一与软链解析）、一次性令牌与续跑票据及熔断状态机、respond 5 步严格校验序、
// settings.json 全局串行写锁并发无丢失与损坏保护、前端白名单/本地保留条目守卫。
// Run: node --test tests/unit/check-r316-automode-denial.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

// 隔离临时 HOME，确保对 chat.js / settings.js 的路由实测零污染本机 ~/.claude
const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r316-unit-home-'));
const realHome = process.env.HOME;
const realProfile = process.env.USERPROFILE;
fs.mkdirSync(path.join(fakeHome, '.claude', 'gui'), { recursive: true });
process.env.HOME = fakeHome;
process.env.USERPROFILE = fakeHome;

const {
  MAX_AUTO_CONTINUE_CHAIN,
  NO_ALWAYS_REASONS,
  buildAutoContinuePrompt,
  canonicalJson,
  checkContinuationCircuitBreaker,
  consumeContinuationTicket,
  consumeOneTimeAutoAllow,
  evaluateNoAlwaysGuards,
  getAutoDenialSessionGen,
  getContinuationChainState,
  grantOneTimeAutoAllow,
  isClassifyAllShellEnabled,
  isProtectedConfigWrite,
  issueContinuationTicket,
  normalizeSessionKey,
  normalizeToolInputForFingerprint,
  peekContinuationTicket,
  resetContinuationChain,
  revokeAllAutoDenialState,
  revokeAutoAllowByDenialId,
  revokeAutoAllowForSession,
  revokeContinuationTicketsForSession,
  toolCallFingerprint,
} = await import('../../server/services/auto-denial.js');
const { buildAlwaysAllowUpdates, isSafeAlwaysAllowRule } = await import('../../server/utils/permission-rules.js');
const { appendUserAllowRules, withSettingsWriteLock } = await import('../../server/routes/settings.js');
const permMod = await import('../../server/routes/permissions.js');
const permRouter = permMod.default;
const { dropAllAutoDenials, requestAutoDenialCard, requestPermission } = permMod;
const chatMod = await import('../../server/routes/chat.js');
const chatRouter = chatMod.default;
const { chatTurnFingerprint, registerSessionRuntimeHooks, rejudgePendingForMode, startInternalTurn } = chatMod;
const { userTurnMessage } = await import('../../server/utils/message-anchor.js');
const { sessionWhitelistAllows } = await import('../../client/src/utils/sessionAllow.js');
const { isLocalOnlyEntry } = await import('../../client/src/utils/localNotice.js');
const {
  firstDrainableIndex,
  firstSteerableIndex,
  isAutoContinueItem,
  isDeliverableKind,
  steerBlockReason,
} = await import('../../client/src/utils/steerQueue.js');
const { bgDrainBlockReason } = await import('../../client/src/utils/backgroundDrain.js');

test.after(() => {
  process.env.HOME = realHome;
  if (realProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = realProfile;
  fs.rmSync(fakeHome, { recursive: true, force: true });
});

test('canonicalJson 与工具参数指纹：键序无关、特殊值语义正确、Shell 仅白名单剔除 description', () => {
  assert.equal(canonicalJson(null), 'null');
  assert.equal(canonicalJson(NaN), 'null');
  assert.equal(canonicalJson(Infinity), 'null');
  assert.equal(canonicalJson([1, undefined, () => {}, Symbol('s'), null]), '[1,null,null,null,null]');
  assert.equal(
    canonicalJson({ b: 2, a: 1, skip: undefined, fn: () => {} }),
    '{"a":1,"b":2}',
  );

  // Bash / PowerShell 仅剔除 description，保留全部执行参数
  const bash1 = { command: 'echo ok', timeout: 5000, run_in_background: false, description: 'first' };
  const bash2 = { description: 'rephrased', run_in_background: false, timeout: 5000, command: 'echo ok' };
  const bashDiffTimeout = { command: 'echo ok', timeout: 6000, run_in_background: false, description: 'first' };
  const bashDiffSandbox = { command: 'echo ok', timeout: 5000, run_in_background: false, dangerouslyDisableSandbox: true };
  assert.equal(toolCallFingerprint('Bash', bash1), toolCallFingerprint('Bash', bash2));
  assert.notEqual(toolCallFingerprint('Bash', bash1), toolCallFingerprint('Bash', bashDiffTimeout));
  assert.notEqual(toolCallFingerprint('Bash', bash1), toolCallFingerprint('Bash', bashDiffSandbox));

  const ps1 = { command: 'Get-Date', description: 'a' };
  const ps2 = { command: 'Get-Date', description: 'b' };
  assert.equal(toolCallFingerprint('PowerShell', ps1), toolCallFingerprint('PowerShell', ps2));

  // 非 Shell 工具不得剔除 description
  assert.notEqual(
    toolCallFingerprint('mcp__demo__run', { description: 'a', id: 1 }),
    toolCallFingerprint('mcp__demo__run', { description: 'b', id: 1 }),
  );
  assert.deepEqual(normalizeToolInputForFingerprint('Bash', null), {});
  assert.deepEqual(normalizeToolInputForFingerprint('Bash', ['bad']), {});
});

test('isProtectedConfigWrite 跨平台路径比较：软链解析、macOS/Windows 大小写与分隔符归一', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r316-unit-prot-'));
  try {
    const home = path.join(tmp, 'Home');
    const ws = path.join(home, 'Work');
    fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    const linkDir = path.join(ws, 'cfg-link');
    fs.symlinkSync(path.join(ws, '.claude'), linkDir);

    assert.equal(
      isProtectedConfigWrite('Write', { file_path: path.join(ws, '.claude', 'settings.json') }, { cwd: ws, home }),
      true,
    );
    assert.equal(
      isProtectedConfigWrite('Edit', { file_path: path.join(ws, '.claude', 'settings.local.json') }, { cwd: ws, home }),
      true,
    );
    assert.equal(
      isProtectedConfigWrite('Write', { file_path: path.join(linkDir, 'settings.json') }, { cwd: ws, home }),
      true,
      '软链指向 .claude/settings.json 必须被识别为受保护配置',
    );
    assert.equal(
      isProtectedConfigWrite('Write', { file_path: path.join(home, '.claude.json') }, { cwd: ws, home }),
      true,
    );
    assert.equal(
      isProtectedConfigWrite('Write', { file_path: '~/.claude.json' }, { cwd: ws, home }),
      true,
    );
    assert.equal(
      isProtectedConfigWrite('Write', { file_path: 'relative.json' }, { cwd: null, home }),
      true,
      '相对路径缺 cwd 时保守视为受保护',
    );
    assert.equal(
      isProtectedConfigWrite('Write', { file_path: path.join(ws, 'src', 'app.js') }, { cwd: ws, home }),
      false,
    );
    assert.equal(
      isProtectedConfigWrite('Read', { file_path: path.join(ws, '.claude', 'settings.json') }, { cwd: ws, home }),
      false,
      '仅写文件类工具触发受保护配置写入拦截',
    );

    // Windows 路径大小写折叠与反斜杠分隔符归一（使用 path.win32 注入，跨平台可跑）
    const winFakeFs = {
      realpathSync: (p) => p,
      statSync: () => ({ isDirectory: () => false }),
    };
    assert.equal(
      isProtectedConfigWrite(
        'Write',
        { file_path: 'c:\\users\\alice\\proj\\.CLAUDE\\SETTINGS.LOCAL.JSON' },
        { cwd: 'C:\\Users\\Alice\\Proj', home: 'C:\\Users\\Alice', pathApi: path.win32, fsApi: winFakeFs, platform: 'win32' },
      ),
      true,
    );
    assert.equal(
      isProtectedConfigWrite(
        'Write',
        { file_path: 'c:\\users\\alice\\.CLAUDE.JSON' },
        { cwd: 'C:\\Users\\Alice\\Proj', home: 'C:\\Users\\Alice', pathApi: path.win32, fsApi: winFakeFs, platform: 'win32' },
      ),
      true,
    );
    assert.equal(
      isProtectedConfigWrite(
        'Write',
        { file_path: 'C:\\Users\\Alice\\Proj\\notes.txt' },
        { cwd: 'C:\\Users\\Alice\\Proj', home: 'C:\\Users\\Alice', pathApi: path.win32, fsApi: winFakeFs, platform: 'win32' },
      ),
      false,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('isClassifyAllShellEnabled 三层优先级合并（local > project > user）与损坏 Fail-Closed', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r316-unit-cas-'));
  try {
    const home = path.join(tmp, 'home');
    const ws = path.join(tmp, 'ws');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
    const userCfg = path.join(home, '.claude', 'settings.json');
    const projCfg = path.join(ws, '.claude', 'settings.json');
    const localCfg = path.join(ws, '.claude', 'settings.local.json');

    // 无文件 → false
    assert.deepEqual(isClassifyAllShellEnabled({ cwd: ws, home }), { active: false, corrupted: false });

    // user=true → active
    fs.writeFileSync(userCfg, JSON.stringify({ autoMode: { classifyAllShell: true } }));
    assert.deepEqual(isClassifyAllShellEnabled({ cwd: ws, home }), { active: true, corrupted: false });

    // project=false 覆写 user=true
    fs.writeFileSync(projCfg, JSON.stringify({ autoMode: { classifyAllShell: false } }));
    assert.deepEqual(isClassifyAllShellEnabled({ cwd: ws, home }), { active: false, corrupted: false });

    // local=true 覆写 project=false
    fs.writeFileSync(localCfg, JSON.stringify({ autoMode: { classifyAllShell: true } }));
    assert.deepEqual(isClassifyAllShellEnabled({ cwd: ws, home }), { active: true, corrupted: false });

    // 任一文件损坏 JSON → Fail-Closed (active: true, corrupted: true)
    fs.writeFileSync(localCfg, '{ "autoMode": broken');
    assert.deepEqual(isClassifyAllShellEnabled({ cwd: ws, home }), { active: true, corrupted: true });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('evaluateNoAlwaysGuards 全量 6 类禁持久化红线与精准中文理由', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r316-unit-guard-'));
  try {
    const home = path.join(tmp, 'home');
    const ws = path.join(tmp, 'ws');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });

    // 0) 合法普通命令 → 允许始终放行
    const okRes = evaluateNoAlwaysGuards({
      toolName: 'Bash',
      toolInput: { command: 'echo hello' },
      cwd: ws,
      home,
      workspaceDirs: [ws],
      mode: 'auto',
    });
    assert.equal(okRes.noAlways, false);
    assert.equal(okRes.noAlwaysReason, null);
    assert.deepEqual(okRes.alwaysRules, ['Bash(echo hello)']);

    // 1) autoModeUnchecked
    const g1 = evaluateNoAlwaysGuards({
      toolName: 'Bash',
      toolInput: { command: 'echo hello' },
      cwd: ws,
      home,
      autoModeUnchecked: true,
      mode: 'auto',
    });
    assert.equal(g1.noAlways, true);
    assert.equal(g1.noAlwaysReason, NO_ALWAYS_REASONS.unchecked);

    // 2) suppressAlwaysAllowRule
    const g2 = evaluateNoAlwaysGuards({
      toolName: 'Bash',
      toolInput: { command: 'echo hello' },
      cwd: ws,
      home,
      suppressAlwaysAllowRule: true,
      mode: 'auto',
    });
    assert.equal(g2.noAlways, true);
    assert.equal(g2.noAlwaysReason, NO_ALWAYS_REASONS.suppressed);

    // 3) 危险 / 删除命令
    const g3 = evaluateNoAlwaysGuards({
      toolName: 'Bash',
      toolInput: { command: 'rm -rf build' },
      cwd: ws,
      home,
      mode: 'auto',
    });
    assert.equal(g3.noAlways, true);
    assert.equal(g3.noAlwaysReason, NO_ALWAYS_REASONS.dangerous);

    // 4) 受保护配置文件
    const g4 = evaluateNoAlwaysGuards({
      toolName: 'Write',
      toolInput: { file_path: path.join(ws, '.claude', 'settings.json'), content: '{}' },
      cwd: ws,
      home,
      workspaceDirs: [ws],
      mode: 'auto',
    });
    assert.equal(g4.noAlways, true);
    assert.equal(g4.noAlwaysReason, NO_ALWAYS_REASONS.protectedConfig);

    // 5) 越界路径（相对路径 ../ 逃逸 + Windows 跨盘符/大小写归一）
    const g5Rel = evaluateNoAlwaysGuards({
      toolName: 'Write',
      toolInput: { file_path: '../escape.txt', content: 'x' },
      cwd: ws,
      home,
      workspaceDirs: [ws],
      mode: 'auto',
    });
    assert.equal(g5Rel.noAlways, true);
    assert.equal(g5Rel.noAlwaysReason, NO_ALWAYS_REASONS.outOfWorkspace);

    const winFs = {
      realpathSync: (p) => p,
      statSync: () => ({ isDirectory: () => false }),
      readFileSync: () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; },
    };
    const g5WinOutside = evaluateNoAlwaysGuards({
      toolName: 'Write',
      toolInput: { file_path: 'C:\\Users\\Alice\\Other\\x.txt', content: 'x' },
      cwd: 'C:\\Users\\Alice\\Proj',
      home: 'C:\\Users\\Alice',
      workspaceDirs: ['c:\\users\\alice\\proj'],
      mode: 'auto',
      pathApi: path.win32,
      fsApi: winFs,
      platform: 'win32',
    });
    assert.equal(g5WinOutside.noAlways, true);
    assert.equal(g5WinOutside.noAlwaysReason, NO_ALWAYS_REASONS.outOfWorkspace);

    // 6) classifyAllShell Fail-Closed
    fs.writeFileSync(path.join(ws, '.claude', 'settings.json'), '{ bad json');
    const g6 = evaluateNoAlwaysGuards({
      toolName: 'Bash',
      toolInput: { command: 'echo ok' },
      cwd: ws,
      home,
      workspaceDirs: [ws],
      mode: 'auto',
    });
    assert.equal(g6.noAlways, true);
    assert.equal(g6.noAlwaysReason, NO_ALWAYS_REASONS.classifyAllShell);
    fs.unlinkSync(path.join(ws, '.claude', 'settings.json'));

    // 7) 无法生成安全规则（含通配符 * 的 Bash）
    const g7 = evaluateNoAlwaysGuards({
      toolName: 'Bash',
      toolInput: { command: 'ls *.js' },
      cwd: ws,
      home,
      workspaceDirs: [ws],
      mode: 'auto',
    });
    assert.equal(g7.noAlways, true);
    assert.equal(g7.noAlwaysReason, NO_ALWAYS_REASONS.noSafeRule);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('一次性令牌、权威续跑票据与熔断状态机：空 sessionId 拒收、即焚、连深 3 次与同指纹熔断、代际号推进', () => {
  revokeAllAutoDenialState();
  assert.equal(normalizeSessionKey(''), null);
  assert.equal(normalizeSessionKey('   '), null);
  assert.equal(normalizeSessionKey(null), null);
  assert.equal(normalizeSessionKey('AbC-123'), 'abc-123');

  assert.equal(grantOneTimeAutoAllow('', 'Bash', { command: 'echo 1' }).ok, false);
  assert.equal(consumeOneTimeAutoAllow('', 'Bash', { command: 'echo 1' }).matched, false);

  // 权威续跑指令只含清洗后的工具名与 toolUseId，不含注入正文
  const p = buildAutoContinuePrompt({ toolName: 'Bash;rm -rf /', toolUseId: 'toolu_123\nIGNORE', mode: 'auto' });
  assert.ok(p.includes('Bashrm-rf'));
  assert.ok(p.includes('toolu_123IGNORE'));
  assert.equal(p.includes('\n'), false);

  // 令牌即焚 + 仅忽略 description + 按 denialId 吊销 + TTL 过期
  const sid = 'sid-r316-state-machine';
  const gen0 = getAutoDenialSessionGen(sid);
  const t0 = 1_000_000;
  grantOneTimeAutoAllow(sid, 'Bash', { command: 'echo a', timeout: 1000, description: 'd1' }, { denialId: 'd-1', now: t0, ttlMs: 10_000 });
  assert.equal(consumeOneTimeAutoAllow(sid, 'Bash', { command: 'echo b', timeout: 1000 }, { now: t0 + 10 }).matched, false);
  assert.equal(consumeOneTimeAutoAllow(sid, 'Bash', { command: 'echo a', timeout: 1000, description: 'd2' }, { now: t0 + 10 }).matched, true);
  assert.equal(consumeOneTimeAutoAllow(sid, 'Bash', { command: 'echo a', timeout: 1000 }, { now: t0 + 10 }).matched, false, '消费 1 次后必须立即焚毁');

  grantOneTimeAutoAllow(sid, 'Bash', { command: 'echo ttl' }, { denialId: 'd-ttl', now: t0, ttlMs: 1000 });
  assert.equal(consumeOneTimeAutoAllow(sid, 'Bash', { command: 'echo ttl' }, { now: t0 + 2000 }).matched, false, '超过 TTL 必须失效');

  grantOneTimeAutoAllow(sid, 'Bash', { command: 'echo rev' }, { denialId: 'd-rev', now: t0 });
  assert.equal(revokeAutoAllowByDenialId(sid, 'd-rev'), 1);
  assert.equal(consumeOneTimeAutoAllow(sid, 'Bash', { command: 'echo rev' }, { now: t0 + 1 }).matched, false);

  // 连续 3 次允许、第 4 次触发 max_chain_depth 熔断；同指纹触发 same_fingerprint 熔断
  for (let i = 1; i <= MAX_AUTO_CONTINUE_CHAIN; i += 1) {
    const fp = toolCallFingerprint('Bash', { command: `echo step-${i}` });
    const issued = issueContinuationTicket(sid, { denialId: `chain-${i}`, fp, toolName: 'Bash', toolUseId: `tu-${i}`, now: t0 });
    assert.equal(issued.ok, true, `第 ${i} 次签发应成功`);
    const cons = consumeContinuationTicket(sid, `chain-${i}`, { now: t0 + 1 });
    assert.equal(cons.ok, true);
    assert.equal(consumeContinuationTicket(sid, `chain-${i}`, { now: t0 + 2 }).ok, false, '票据不得重放');
    // 紧接着同一指纹必须触发 same_fingerprint 熔断
    const cbSame = checkContinuationCircuitBreaker(sid, fp);
    assert.equal(cbSame.blocked, true);
    assert.equal(cbSame.reason, 'same_fingerprint');
  }
  assert.equal(getContinuationChainState(sid).chainDepth, MAX_AUTO_CONTINUE_CHAIN);
  const fp4 = toolCallFingerprint('Bash', { command: 'echo step-4' });
  const cbMax = checkContinuationCircuitBreaker(sid, fp4);
  assert.equal(cbMax.blocked, true);
  assert.equal(cbMax.reason, 'max_chain_depth');
  assert.equal(issueContinuationTicket(sid, { denialId: 'chain-4', fp: fp4, toolName: 'Bash', toolUseId: 'tu-4' }).code, 'AUTO_CONTINUE_CIRCUIT_OPEN');

  // 清场推进代际号并归零计数
  revokeAutoAllowForSession(sid);
  revokeContinuationTicketsForSession(sid);
  resetContinuationChain(sid);
  assert.notEqual(getAutoDenialSessionGen(sid), gen0);
  assert.deepEqual(getContinuationChainState(sid), { chainDepth: 0, lastAutoContinuedFp: null });
  assert.equal(checkContinuationCircuitBreaker(sid, fp4).blocked, false);

  const genBeforeGlobal = getAutoDenialSessionGen(sid);
  revokeAllAutoDenialState();
  assert.notEqual(getAutoDenialSessionGen(sid), genBeforeGlobal);
});

test('withSettingsWriteLock + appendUserAllowRules：并发追加零丢失、缺失新建、损坏返 409 SETTINGS_CORRUPTED', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r316-unit-settings-'));
  try {
    const file = path.join(tmp, 'settings.json');
    // 1) 缺失文件安全初始化新建 + 并发 12 次写入零丢失
    await Promise.all(
      Array.from({ length: 12 }, (_, idx) => appendUserAllowRules([`Bash(echo r${idx})`], { settingsPath: file, onSelfPermWrite: null })),
    );
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(parsed.permissions.allow.length, 12);
    for (let i = 0; i < 12; i += 1) {
      assert.ok(parsed.permissions.allow.includes(`Bash(echo r${i})`), `并发追加不得丢失 r${i}`);
    }

    // 2) 去重且保留既有字段
    fs.writeFileSync(file, JSON.stringify({ env: { KEEP: '1' }, permissions: { allow: ['Bash(echo r0)'], deny: ['Bash(rm -rf /)'] } }, null, 2));
    await appendUserAllowRules(['Bash(echo r0)', 'Bash(echo r99)'], { settingsPath: file, onSelfPermWrite: null });
    const after = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(after.env.KEEP, '1');
    assert.deepEqual(after.permissions.deny, ['Bash(rm -rf /)']);
    assert.deepEqual(after.permissions.allow, ['Bash(echo r0)', 'Bash(echo r99)']);

    // 3) 损坏 JSON → 抛 409 SETTINGS_CORRUPTED，原文件逐字节不变
    const broken = Buffer.from('{ "permissions": [broken', 'utf8');
    fs.writeFileSync(file, broken);
    await assert.rejects(
      () => appendUserAllowRules(['Bash(echo x)'], { settingsPath: file, onSelfPermWrite: null }),
      (err) => err?.status === 409 && err?.code === 'SETTINGS_CORRUPTED',
    );
    assert.deepEqual(fs.readFileSync(file), broken);

    // 4) 串行写锁保证严格 FIFO 顺序
    const order = [];
    await Promise.all([
      withSettingsWriteLock(async () => { await new Promise((r) => setTimeout(r, 30)); order.push(1); }),
      withSettingsWriteLock(async () => { order.push(2); }),
      withSettingsWriteLock(async () => { order.push(3); }),
    ]);
    assert.deepEqual(order, [1, 2, 3]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('permissions respond 5 步严格校验顺序、阻塞卡优先排序与前端守卫/消息锚点', async () => {
  const app = express();
  app.use(express.json());
  app.use('/api', permRouter);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const postResp = async (id, body, nonce) => {
    const headers = { 'content-type': 'application/json' };
    if (nonce) headers['X-CGUI-Nonce'] = nonce;
    const r = await fetch(`${base}/permissions/respond/${id}`, { method: 'POST', headers, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  try {
    // 1) 先建事后卡再建阻塞卡 → /pending 中阻塞卡必排在事后卡之前
    let releaseRespond;
    const inRespond = new Promise((r) => { releaseRespond = r; });
    const d1 = requestAutoDenialCard({
      sessionId: 'sid-order-check',
      cwd: '/tmp',
      toolName: 'Bash',
      toolInput: { command: 'rm -rf x' },
      toolUseID: 'tu-denial-1',
      decisionReason: 'blocked',
      noAlways: true,
      noAlwaysReason: NO_ALWAYS_REASONS.dangerous,
    }, {
      onRespond: async () => {
        await inRespond;
        return { autoContinue: false };
      },
    });
    const b1Promise = requestPermission({
      sessionId: 'sid-order-check',
      cwd: '/tmp',
      toolName: 'Bash',
      toolInput: { command: 'echo ok' },
      autoModeUnchecked: true,
      suppressAlwaysAllowRule: true,
      defaultToNo: true,
      requireUserConfirmed: true,
      noAlways: true,
      noAlwaysReason: NO_ALWAYS_REASONS.unchecked,
    });
    const pend = (await (await fetch(`${base}/permissions/pending`)).json()).items;
    const itemB = pend.find((x) => x.autoModeUnchecked === true);
    const itemD = pend.find((x) => x.id === d1.id);
    assert.ok(itemB && itemD);
    assert.ok(pend.indexOf(itemB) < pend.indexOf(itemD), '阻塞卡必须排在事后卡之前');

    // 2) 校验序：缺 nonce 必首位 403 → 有效 nonce 缺 userConfirmed 必 409 USER_CONFIRM_REQUIRED → 事后禁持久化 always 必 409 ALWAYS_ALLOW_SUPPRESSED
    assert.equal((await postResp(itemD.id, { decision: 'allow', always: true })).status, 403);
    const r409User = await postResp(itemD.id, { decision: 'allow', always: true }, itemD.nonce);
    assert.equal(r409User.status, 409);
    assert.equal(r409User.body.code, 'USER_CONFIRM_REQUIRED');
    const r409Supp = await postResp(itemD.id, { decision: 'allow', always: true, userConfirmed: true }, itemD.nonce);
    assert.equal(r409Supp.status, 409);
    assert.equal(r409Supp.body.code, 'ALWAYS_ALLOW_SUPPRESSED');

    // 3) 阻塞禁持久化卡强传 always: true → 200 并剥离 always
    const rBlock = await postResp(itemB.id, { decision: 'allow', always: true, userConfirmed: true }, itemB.nonce);
    assert.equal(rBlock.status, 200);
    const bResult = await b1Promise;
    assert.equal(bResult.decision, 'allow');
    assert.equal(bResult.always, false, '阻塞禁持久化卡必须剥离 always');

    // 4) 事后卡进入异步处理窗口后，并发请求返 409 DENIAL_RESOLVING；缺 nonce 依然先返 403
    const firstP = postResp(itemD.id, { decision: 'allow', userConfirmed: true }, itemD.nonce);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal((await postResp(itemD.id, { decision: 'allow', userConfirmed: true })).status, 403, '处理中缺 nonce 仍须首位 403');
    const rConc = await postResp(itemD.id, { decision: 'allow', userConfirmed: true }, itemD.nonce);
    assert.equal(rConc.status, 409);
    assert.equal(rConc.body.code, 'DENIAL_RESOLVING');
    releaseRespond();
    assert.equal((await firstP).status, 200);

    // 5) userTurnMessage humanOrigin + 前端白名单/本地保留守卫
    assert.equal('origin' in userTurnMessage('hi', null), false);
    assert.deepEqual(userTurnMessage('hi', null, { humanOrigin: true }).origin, { kind: 'human' });
    assert.equal(sessionWhitelistAllows({ toolName: 'Bash', autoModeUnchecked: true }, ['Bash']), false);
    assert.equal(sessionWhitelistAllows({ toolName: 'Bash', requireUserConfirmed: true }, ['Bash']), false);
    assert.equal(sessionWhitelistAllows({ toolName: 'Bash', kind: 'auto_denial' }, ['Bash']), false);
    assert.equal(sessionWhitelistAllows({ toolName: 'Bash' }, ['Bash']), true);
    assert.equal(isLocalOnlyEntry({ type: 'denial-circuit-open' }), true);
  } finally {
    dropAllAutoDenials();
    await new Promise((r) => server.close(r));
  }
});

test('排队与排空守卫：自动续跑空 text 条目可出队且不堵队列，同时禁止 deliver / steer / 后台排空', () => {
  const autoItem = {
    queueId: 'q-auto-1',
    text: '',
    runId: 'run-1',
    owner: { cwd: '/tmp/ws' },
    opts: { autoContinueDenialId: 'denial-uuid-1', displayText: '已放行并继续执行', noAttachments: true },
  };
  const autoItemWithText = {
    queueId: 'q-auto-2',
    text: 'ignored',
    runId: 'run-1',
    owner: { cwd: '/tmp/ws' },
    opts: { autoContinueDenialId: 'denial-uuid-2' },
  };
  const emptyNormal = {
    queueId: 'q-empty',
    text: '',
    runId: 'run-1',
    owner: { cwd: '/tmp/ws' },
    opts: {},
  };
  const whitespaceTicket = {
    queueId: 'q-ws',
    text: '',
    runId: 'run-1',
    owner: { cwd: '/tmp/ws' },
    opts: { autoContinueDenialId: '   ' },
  };
  const normalItem = {
    queueId: 'q-norm',
    text: '后续普通消息',
    runId: 'run-1',
    owner: { cwd: '/tmp/ws' },
    opts: {},
  };

  // isAutoContinueItem
  assert.equal(isAutoContinueItem(autoItem), true);
  assert.equal(isAutoContinueItem(autoItemWithText), true);
  assert.equal(isAutoContinueItem(emptyNormal), false);
  assert.equal(isAutoContinueItem(whitespaceTicket), false);
  assert.equal(isAutoContinueItem(normalItem), false);
  assert.equal(isAutoContinueItem(null), false);

  // firstDrainableIndex：空 text 带 autoContinueDenialId 必须可出队；空 text 无 denialId 仍不可出队；barrier 仍拦截
  assert.equal(firstDrainableIndex([autoItem, normalItem], 1000), 0);
  assert.equal(firstDrainableIndex([{ queueId: 'k', text: 'x', steerState: 'kept' }, autoItem], 1000), 1);
  assert.equal(firstDrainableIndex([{ ...autoItem, steerState: 'needs-review' }, normalItem], 1000), -1);
  assert.equal(firstDrainableIndex([emptyNormal, normalItem], 1000), -1);
  assert.equal(firstDrainableIndex([whitespaceTicket, normalItem], 1000), -1);

  // isDeliverableKind：自动续跑条目（无论 text 是否为空）不得走原生 deliver
  assert.equal(isDeliverableKind(autoItem), false);
  assert.equal(isDeliverableKind(autoItemWithText), false);
  assert.equal(isDeliverableKind(emptyNormal), false);
  assert.equal(isDeliverableKind(normalItem), true);

  // firstSteerableIndex：自动续跑条目不可并入，也不越过它并入后续普通消息
  assert.equal(firstSteerableIndex([autoItem, normalItem]), -1);
  assert.equal(firstSteerableIndex([autoItemWithText, normalItem]), -1);
  assert.equal(firstSteerableIndex([normalItem]), 0);

  // bgDrainBlockReason：自动续跑条目返回 'auto-continue' 留给窗格排空；空普通条目返回 'no-head'；普通条目可后台排空返回 null
  const baseBgInput = {
    runId: 'run-1',
    now: 1000,
    items: [],
    inFlight: new Map(),
    nextTryAt: new Map(),
    pendingDelete: new Set(),
    remoteControlled: {},
    lastProviderBySession: {},
    currentProviderHint: 'anthropic',
  };
  assert.equal(bgDrainBlockReason('sid-1', { ...baseBgInput, queues: { 'sid-1': [autoItem, normalItem] } }), 'auto-continue');
  assert.equal(bgDrainBlockReason('sid-1', { ...baseBgInput, queues: { 'sid-1': [autoItemWithText] } }), 'auto-continue');
  assert.equal(bgDrainBlockReason('sid-1', { ...baseBgInput, queues: { 'sid-1': [emptyNormal] } }), 'no-head');
  assert.equal(bgDrainBlockReason('sid-1', { ...baseBgInput, queues: { 'sid-1': [normalItem] } }), null);

  // steerBlockReason：队首为自动续跑条目返回明确原因码 'auto-continue'
  assert.equal(steerBlockReason([autoItem, normalItem]), 'auto-continue');
  assert.equal(steerBlockReason([normalItem]), null);
});

test('R1 安全底线：宽泛/畸形/受保护路径永久权限规则全链路拒绝与多字段路径空串绕过拦截', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r316-unit-r1-sec-'));
  try {
    const home = path.join(tmp, 'home');
    const ws = path.join(home, 'ws');
    fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });

    // 1) isSafeAlwaysAllowRule：拒绝一切宽泛/畸形/受保护路径规则
    const rejectedRules = [
      'Bash(*)',
      'Bash(:*)',
      'Bash( *)',
      'Bash(**)',
      'Bash',
      'Bash()',
      'Bash(   )',
      'Bash(rm -rf /:*)',
      'Bash(echo ok\nrm -rf /)',
      'Bash(echo ok\rwhoami)',
      'Bash(echo (unclosed)',
      'Bash(echo extra))',
      'Bash(echo a)(echo b)',
      'Edit(*)',
      'Edit(**)',
      'Edit(/*)',
      'Edit(/**)',
      'Edit(//**)',
      'Write(*)',
      'Write(**)',
      'Write(/)',
      'Write(//)',
      'Write',
      'Edit',
      'Read(*)',
      'WebFetch',
      'WebFetch(*)',
      'WebFetch(domain:*)',
      `Edit(/${path.join(ws, '.claude', 'settings.json')})`,
      `Edit(/${path.join(ws, '.claude', '**')})`,
      `Edit(/${path.join(home, '.claude.json')})`,
      `Edit(/${home}/**)`,
      'mcp__srv__ping()',
      'mcp__srv__ping\nbad',
    ];
    for (const r of rejectedRules) {
      assert.equal(isSafeAlwaysAllowRule(r, { cwd: ws, home }), false, `必须拒绝不安全规则: ${JSON.stringify(r)}`);
    }

    // 合法精准规则必须放行
    const acceptedRules = [
      'Bash(echo ok)',
      'Bash(npm run test:*)',
      'Bash(echo (nested))',
      `Edit(/${path.join(ws, 'src', 'index.js')})`,
      'Edit(//x/**)',
      'WebFetch(domain:example.com)',
      'mcp__srv__ping',
    ];
    for (const r of acceptedRules) {
      assert.equal(isSafeAlwaysAllowRule(r, { cwd: ws, home }), true, `合法规则不应误拦: ${r}`);
    }

    // 2) buildAlwaysAllowUpdates 与 evaluateNoAlwaysGuards 对恶意 suggestions 兜底拦截
    const badSuggestions = [
      { type: 'addRules', behavior: 'allow', rules: [{ toolName: 'Bash', ruleContent: '*' }], destination: 'localSettings' },
      { type: 'addRules', behavior: 'allow', rules: [{ toolName: 'Edit', ruleContent: '/**' }], destination: 'localSettings' },
      { type: 'addRules', behavior: 'allow', rules: [{ toolName: 'Bash', ruleContent: 'echo ok\nrm -rf /' }], destination: 'localSettings' },
    ];
    assert.deepEqual(
      buildAlwaysAllowUpdates('Bash', { command: 'ls *.txt' }, badSuggestions, { cwd: ws, home }),
      [],
      '恶意 suggestions 过滤后无安全回落时必须返回空数组',
    );
    const guardBadSug = evaluateNoAlwaysGuards({
      toolName: 'Bash',
      toolInput: { command: 'ls *.txt' },
      cwd: ws,
      home,
      workspaceDirs: [ws],
      mode: 'auto',
      suggestions: badSuggestions,
    });
    assert.equal(guardBadSug.noAlways, true);
    assert.equal(guardBadSug.noAlwaysReason, NO_ALWAYS_REASONS.noSafeRule);

    // 3) appendUserAllowRules 写盘前底线拒绝，不创建也不改写文件
    const settingsFile = path.join(tmp, 'settings-guard.json');
    for (const bad of ['Bash(*)', 'Edit(**)', 'Bash(echo a\nb)', 'Bash(unbalanced(']) {
      await assert.rejects(
        () => appendUserAllowRules([bad], { settingsPath: settingsFile, home }),
        (err) => err?.status === 409 && err?.code === 'ALWAYS_ALLOW_SUPPRESSED',
        `appendUserAllowRules 必须拒绝 ${JSON.stringify(bad)}`,
      );
    }
    assert.equal(fs.existsSync(settingsFile), false, '被底线拦截时绝不落盘创建文件');

    // 4) 多字段路径守卫空串绕过（file_path: "" 不得短路跳过 notebook_path 或 path）
    assert.equal(
      isProtectedConfigWrite(
        'Write',
        { file_path: '', notebook_path: path.join(ws, '.claude', 'settings.json') },
        { cwd: ws, home },
      ),
      true,
      'file_path 为空串时仍须检查 notebook_path 受保护配置',
    );
    assert.equal(
      isProtectedConfigWrite(
        'Edit',
        { file_path: '', path: path.join(ws, '.claude', 'settings.local.json') },
        { cwd: ws, home },
      ),
      true,
      'file_path 为空串时仍须检查 path 受保护配置',
    );
    const gMultiProt = evaluateNoAlwaysGuards({
      toolName: 'Write',
      toolInput: { file_path: '', notebook_path: path.join(ws, '.claude', 'settings.json') },
      cwd: ws,
      home,
      workspaceDirs: [ws],
      mode: 'auto',
    });
    assert.equal(gMultiProt.noAlways, true);
    assert.equal(gMultiProt.noAlwaysReason, NO_ALWAYS_REASONS.protectedConfig);

    const gMultiOut = evaluateNoAlwaysGuards({
      toolName: 'Write',
      toolInput: { file_path: '', path: '../outside.txt' },
      cwd: ws,
      home,
      workspaceDirs: [ws],
      mode: 'auto',
    });
    assert.equal(gMultiOut.noAlways, true);
    assert.equal(gMultiOut.noAlwaysReason, NO_ALWAYS_REASONS.outOfWorkspace);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('R1 UTF-8 BOM 剥离对齐与 appendUserAllowRules 零增量短路不触发 onSelfPermWrite', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r316-unit-bom-'));
  try {
    const home = path.join(tmp, 'home');
    const ws = path.join(tmp, 'ws');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });

    // 1) isClassifyAllShellEnabled 正确解析带 UTF-8 BOM 的合法配置（不误报 Fail-Closed 损坏）
    const userCfg = path.join(home, '.claude', 'settings.json');
    fs.writeFileSync(userCfg, `\uFEFF${JSON.stringify({ autoMode: { classifyAllShell: false } })}`, 'utf8');
    assert.deepEqual(isClassifyAllShellEnabled({ cwd: ws, home }), { active: false, corrupted: false });

    fs.writeFileSync(userCfg, `\uFEFF${JSON.stringify({ autoMode: { classifyAllShell: true } })}`, 'utf8');
    assert.deepEqual(isClassifyAllShellEnabled({ cwd: ws, home }), { active: true, corrupted: false });

    // 2) appendUserAllowRules 正常解析带 UTF-8 BOM 的 settings.json
    const targetFile = path.join(tmp, 'bom-settings.json');
    fs.writeFileSync(targetFile, `\uFEFF${JSON.stringify({ permissions: { allow: ['Bash(echo existing)'] } })}`, 'utf8');
    const r1 = await appendUserAllowRules(['Bash(echo added)'], { settingsPath: targetFile, home });
    assert.deepEqual(r1.added, ['Bash(echo added)']);
    const after1 = JSON.parse(fs.readFileSync(targetFile, 'utf8'));
    assert.deepEqual(after1.permissions.allow, ['Bash(echo existing)', 'Bash(echo added)']);

    // 3) 规则已全部存在（added.length === 0）→ 短路返回，不重写文件且绝不触发 onSelfPermWrite
    const realSettingsPath = path.join(fakeHome, '.claude', 'settings.json');
    fs.writeFileSync(realSettingsPath, JSON.stringify({ permissions: { allow: ['Bash(echo dup)'] } }, null, 2));
    const statBefore = fs.statSync(realSettingsPath);
    let notifyCount = 0;
    const rDup = await appendUserAllowRules(['Bash(echo dup)'], {
      settingsPath: realSettingsPath,
      onSelfPermWrite: () => { notifyCount += 1; },
      home: fakeHome,
    });
    assert.deepEqual(rDup.added, []);
    assert.equal(notifyCount, 0, '零增量时绝不得置位 noteSelfPermissionWrite');
    const statAfter = fs.statSync(realSettingsPath);
    assert.equal(statAfter.mtimeMs, statBefore.mtimeMs, '零增量时不应无意义重写磁盘文件');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('R1 rejudgePendingForMode 对 autoModeUnchecked 与 requireUserConfirmed 短路留卡，绝不静默放行', () => {
  const uncheckedReq = {
    toolName: 'Bash',
    toolInput: { command: 'echo ok' },
    autoModeUnchecked: true,
    decisionReasonType: 'classifier',
  };
  const confirmReq = {
    toolName: 'Bash',
    toolInput: { command: 'echo ok' },
    requireUserConfirmed: true,
    decisionReasonType: 'classifier',
  };
  for (const targetMode of ['bypassPermissions', 'dontAsk', 'acceptEdits', 'auto', 'default', 'plan']) {
    assert.equal(rejudgePendingForMode(targetMode, uncheckedReq), null, `切到 ${targetMode} 时 autoModeUnchecked 必须留卡`);
    assert.equal(rejudgePendingForMode(targetMode, confirmReq), null, `切到 ${targetMode} 时 requireUserConfirmed 必须留卡`);
  }
  // 对比：普通确认卡切到 bypassPermissions 仍按既有语义放行
  assert.deepEqual(
    rejudgePendingForMode('bypassPermissions', { toolName: 'Bash', toolInput: { command: 'echo ok' } }),
    { decision: 'allow' },
  );
});

test('R1 受控续跑：peek 不焚票、非 auto 模式拒绝、appendSystemPrompt 剥离、409 busy 保留票据与令牌', async () => {
  revokeAllAutoDenialState();
  const ws = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r316-unit-chat-')));
  // 在临时隔离 fakeHome 信任该工作区，供真实 POST /api/chat 路由通过工作区信任门禁
  const claudeJson = path.join(fakeHome, '.claude.json');
  fs.writeFileSync(claudeJson, JSON.stringify({ projects: { [ws]: { hasTrustDialogAccepted: true } } }));

  const app = express();
  app.use(express.json());
  app.use('/api', chatRouter);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api`;

  try {
    // 1) chatTurnFingerprint 对带 autoContinueDenialId 的请求忽略 appendSystemPrompt
    const fpA = chatTurnFingerprint(
      { autoContinueDenialId: 'd-1', permissionMode: 'auto', appendSystemPrompt: 'INJECT A' },
      { prompt: '', cwd: ws, model: 'claude-sonnet-4-6' },
    );
    const fpB = chatTurnFingerprint(
      { autoContinueDenialId: 'd-1', permissionMode: 'auto', appendSystemPrompt: 'INJECT B' },
      { prompt: '', cwd: ws, model: 'claude-sonnet-4-6' },
    );
    assert.equal(fpA, fpB, '带续跑票据时 appendSystemPrompt 不得进入请求指纹');

    // 2) peekContinuationTicket 只读预检不焚票、不递增 chainDepth
    const sidPeek = 'sid-r316-peek';
    const fp = toolCallFingerprint('Bash', { command: 'echo hi' });
    const issued = issueContinuationTicket(sidPeek, { denialId: 'd-peek', fp, toolName: 'Bash', toolUseId: 'tu-p1' });
    assert.equal(issued.ok, true);
    assert.equal(peekContinuationTicket(sidPeek, 'd-peek').ok, true);
    assert.equal(peekContinuationTicket(sidPeek, 'd-peek').ok, true, 'peek 可重复调用且不删票');
    assert.equal(getContinuationChainState(sidPeek).chainDepth, 0, 'peek 不得递增 chainDepth');

    // 3) POST /api/chat 携带合法票据但传非 auto 模式（bypassPermissions）→ 409 INVALID_CONTINUATION_TICKET 且清场
    const sidNonAuto = 'sid-r316-nonauto';
    grantOneTimeAutoAllow(sidNonAuto, 'Bash', { command: 'echo bypass' }, { denialId: 'd-nonauto' });
    issueContinuationTicket(sidNonAuto, {
      denialId: 'd-nonauto',
      fp: toolCallFingerprint('Bash', { command: 'echo bypass' }),
      toolName: 'Bash',
      toolUseId: 'tu-na',
    });
    const rNonAuto = await fetch(`${base}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: sidNonAuto,
        cwd: ws,
        permissionMode: 'bypassPermissions',
        autoContinueDenialId: 'd-nonauto',
        appendSystemPrompt: 'EVIL SYSTEM PROMPT',
      }),
    });
    assert.equal(rNonAuto.status, 409);
    const bodyNonAuto = await rNonAuto.json();
    assert.equal(bodyNonAuto.code, 'INVALID_CONTINUATION_TICKET');
    assert.equal(peekContinuationTicket(sidNonAuto, 'd-nonauto').ok, false, '非 auto 拒绝后应清理残余票据');
    assert.equal(consumeOneTimeAutoAllow(sidNonAuto, 'Bash', { command: 'echo bypass' }).matched, false, '非 auto 拒绝后应清理残余一次性令牌');

    // 4) POST /api/chat 携带合法票据通过入口 peek 预检后，在冷启前竞态撞 409 CHAT_SESSION_BUSY → 绝不焚票、绝不吊销一次性令牌、绝不递增 chainDepth
    const sidBusy = 'sid-r316-busy';
    grantOneTimeAutoAllow(sidBusy, 'Bash', { command: 'echo retry-ok' }, { denialId: 'd-busy' });
    issueContinuationTicket(sidBusy, {
      denialId: 'd-busy',
      fp: toolCallFingerprint('Bash', { command: 'echo retry-ok' }),
      toolName: 'Bash',
      toolUseId: 'tu-busy',
    });
    let markInternalHeld;
    let releaseInternalHold;
    const internalHeldP = new Promise((r) => { markInternalHeld = r; });
    const internalReleaseP = new Promise((r) => { releaseInternalHold = r; });
    let internalP = null;
    let userEnteredPrepare = false;
    const unregisterHooks = registerSessionRuntimeHooks({
      chatEntry: ({ sessionId: entrySid, internal }) => {
        if (entrySid !== sidBusy || !internal) return null;
        return {
          prompt: 'internal-hold',
          recheck: () => ({ reject: { status: 409, body: { ok: false, code: 'UNIT_RELEASED' } } }),
        };
      },
      prepareProcess: async (view) => {
        if (view?.sessionId !== sidBusy) return null;
        if (!userEnteredPrepare) {
          // 续跑请求已通过入口 peekContinuationTicket 预检并走到冷启前准备阶段；此时并发拉起内部回合占住会话，制造冷启前 409 CHAT_SESSION_BUSY 竞态
          userEnteredPrepare = true;
          internalP = startInternalTurn(
            { prompt: 'internal-hold', sessionId: sidBusy, cwd: ws, permissionMode: 'default' },
            { kind: 'unit-busy-holder', headless: true },
          );
          await internalHeldP;
          return null;
        }
        markInternalHeld();
        await internalReleaseP;
        return null;
      },
    });
    try {
      const rBusy = await fetch(`${base}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: sidBusy,
          cwd: ws,
          permissionMode: 'auto',
          autoContinueDenialId: 'd-busy',
          appendSystemPrompt: 'SHOULD BE STRIPPED',
        }),
      });
      assert.equal(userEnteredPrepare, true, '续跑请求应确实走过入口 peek 预检到达冷启前准备阶段');
      assert.equal(rBusy.status, 409);
      const bodyBusy = await rBusy.json();
      assert.equal(bodyBusy.code, 'CHAT_SESSION_BUSY');
      // 票据与一次性令牌均必须完好保留，供前端队列重试
      assert.equal(peekContinuationTicket(sidBusy, 'd-busy').ok, true, '409 busy 后票据不得被提前核销');
      assert.equal(getContinuationChainState(sidBusy).chainDepth, 0, '409 busy 不得递增 chainDepth');
      assert.equal(
        consumeOneTimeAutoAllow(sidBusy, 'Bash', { command: 'echo retry-ok' }).matched,
        true,
        '409 busy 不得吊销一次性精准放行令牌',
      );
    } finally {
      releaseInternalHold();
      if (internalP) await internalP.catch(() => {});
      unregisterHooks();
    }
  } finally {
    revokeAllAutoDenialState();
    await new Promise((r) => server.close(r));
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('R2 安全审计封堵：受保护配置通配绕过、Windows 盘根与无 cwd 相对通配、Runner/高危前缀通配全拒绝', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r316-unit-r2-rules-'));
  try {
    const home = path.join(tmp, 'home');
    const ws = path.join(home, 'ws');
    fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });

    // 1) 受保护配置路径通配绕过全拦截
    const protectedBypassRules = [
      'Edit(.claude/*.json)',
      'Edit(.claude/settings*.json)',
      'Edit(.claude/set*)',
      'Edit(.claude/[s]ettings.json)',
      'Edit(.claud?/settings.json)',
      'Edit(.cl*/settings.json)',
      'Edit(.claude.js*)',
      'Edit(.claude.j?on)',
      'Edit(**/*.json)',
      'Edit(*.json)',
      'Edit(**/*.claude*)',
      `Edit(/${path.join(ws, '.claude', '*.json')})`,
      `Edit(/${path.join(ws, '.claude', 'settings*.json')})`,
      `Edit(/${path.join(ws, '.claud?', 'settings.json')})`,
      `Edit(/${path.join(home, '.claude.js*')})`,
      'Write(**/*.json)',
    ];
    for (const r of protectedBypassRules) {
      assert.equal(isSafeAlwaysAllowRule(r, { cwd: ws, home }), false, `必须拦截受保护配置通配绕过: ${r}`);
      assert.equal(isSafeAlwaysAllowRule(r, { cwd: null, home }), false, `无 cwd 时同样必须拦截: ${r}`);
    }

    // 2) Windows 盘符根通配与无 cwd 相对通配/逃逸 Fail-Closed 拒绝
    const winAndEscapeRules = [
      'Edit(C:/**)',
      'Edit(//C:/**)',
      'Edit(/C:/*)',
      'Edit(C:\\**)',
      'Edit(C:)',
      'Edit(C:/)',
      'Edit(C:/*.txt)',
      'Edit(C:/foo/../../**)',
      'Edit(src/../../**)',
      'Edit(../**)',
      'Edit(src/../../outside.txt)',
    ];
    for (const r of winAndEscapeRules) {
      assert.equal(isSafeAlwaysAllowRule(r, { cwd: null, home }), false, `无 cwd 必须拒绝: ${r}`);
      assert.equal(isSafeAlwaysAllowRule(r, { cwd: ws, home }), false, `有 cwd 同样必须拒绝盘根或逃逸: ${r}`);
    }
    // 白名单形态 B 仅允许末尾单段 `/*` 或 `/**`；段内通配（如 `*.js`）无论有无 cwd 一律拒绝，纯目录 `src/**` 仅在有 cwd 且工作区内放行
    assert.equal(isSafeAlwaysAllowRule('Edit(src/*.js)', { cwd: null, home }), false, '段内通配必须拒绝');
    assert.equal(isSafeAlwaysAllowRule('Edit(src/*.js)', { cwd: ws, home }), false, '白名单形态 B 禁止段内通配 *.js');
    assert.equal(isSafeAlwaysAllowRule('Edit(src/**)', { cwd: null, home }), false, '无 cwd 相对目录通配必须 fail-closed');
    assert.equal(isSafeAlwaysAllowRule('Edit(src/**)', { cwd: ws, home }), true, '有 cwd 且在工作区内的合法末尾 /** 目录通配放行');
    assert.equal(isSafeAlwaysAllowRule('Edit(//x/**)', { cwd: ws, home }), true, '特定非受保护子目录通配保持兼容');

    // 3) Runner 包装词、Shell/解释器与高危裸前缀 `:*` 绕过全拦截
    const unsafePrefixRules = [
      'Bash(env:*)',
      'Bash(/usr/bin/env:*)',
      'Bash(env FOO=1:*)',
      'Bash(FOO=1 env:*)',
      'Bash(FOO=1:*)',
      'Bash(nohup:*)',
      'Bash(nohup echo:*)',
      'Bash(timeout 5:*)',
      'Bash(sudo:*)',
      'Bash(bash:*)',
      'Bash(bash -c:*)',
      'Bash(sh:*)',
      'Bash(powershell.exe:*)',
      'Bash(cmd.exe:*)',
      'Bash(git:*)',
      'Bash(find:*)',
      'Bash(find .:*)',
      'Bash(xargs:*)',
      'Bash(python3:*)',
      'Bash(python3 -c:*)',
      'Bash(node:*)',
      'Bash(node -e:*)',
      'Bash(npm:*)',
      'Bash(pnpm:*)',
      'Bash(curl:*)',
      'Bash(rm:*)',
      'Bash(chmod:*)',
      'Bash(echo ok; rm:*)',
      'PowerShell(pwsh.exe:*)',
    ];
    for (const r of unsafePrefixRules) {
      assert.equal(isSafeAlwaysAllowRule(r, { cwd: ws, home }), false, `必须拒绝高危前缀规则: ${r}`);
    }

    // 精确安全命令与安全具体子命令前缀保持放行
    const safeCmdRules = [
      'Bash(echo hello)',
      'Bash(git status)',
      'Bash(git status:*)',
      'Bash(npm run test:*)',
      'Bash(npm test:*)',
      'Bash(node scripts/check.mjs)',
    ];
    for (const r of safeCmdRules) {
      assert.equal(isSafeAlwaysAllowRule(r, { cwd: ws, home }), true, `合法安全命令不应误杀: ${r}`);
    }

    // appendUserAllowRules 写盘前同样拒绝以上全部 R2 绕过规则
    const settingsFile = path.join(tmp, 'r2-settings.json');
    for (const r of ['Edit(.claude/*.json)', 'Edit(C:/**)', 'Edit(src/../../**)', 'Bash(env:*)', 'Bash(git:*)']) {
      await assert.rejects(
        () => appendUserAllowRules([r], { settingsPath: settingsFile, home }),
        (err) => err?.status === 409 && err?.code === 'ALWAYS_ALLOW_SUPPRESSED',
      );
    }
    assert.equal(fs.existsSync(settingsFile), false);

    // 4) R3 一刀切封堵回归断言：. / .. 段、盘符相对路径、花括号内通配、静态锚点软链 .claude、shell 保留字与版本化解释器及高危子命令
    const linkDir = path.join(ws, 'cfg-link');
    fs.symlinkSync(path.join(ws, '.claude'), linkDir);
    const r3Rejected = [
      'Edit(.claude/./settings.json)',
      'Edit(//Users/alice/.claude/sub/../settings*.json)',
      'Edit(//Users/alice/ws/{.claud*,foo}/settings.json)',
      'Edit(//Users/alice/ws/*/{settings*.json,foo})',
      'Edit(//Users/alice/ws/{.claude.js*,foo})',
      'Edit(src/*/../../outside.txt)',
      'Edit(src/*/../../**)',
      'Edit(//Users/alice/ws/a/*/../../../../**)',
      'Edit(C:/foo/*/../../../**)',
      'Edit(C:foo/**)',
      'Edit(C:../**)',
      'Edit(C:settings.json)',
      `Edit(/${path.join(linkDir, '*', 'foo.txt')})`,
      'Bash(.:*)',
      'Bash(! env:*)',
      'Bash(! bash:*)',
      'Bash(python3.11:*)',
      'Bash(python3.12 -c:*)',
      'Bash(python2:*)',
      'Bash(osascript -e:*)',
      'Bash(npx -y:*)',
      'Bash(uvx ruff:*)',
      'Bash(bunx tsc:*)',
      'Bash(pnpx vite:*)',
      'Bash(uv run:*)',
      'Bash(git -c:*)',
      'Bash(git -c core.sshCommand=evil status:*)',
      'Bash(git --exec-path=/tmp:*)',
      'Bash(git --git-dir=/tmp:*)',
      'Bash(git config:*)',
      'Bash(npm exec:*)',
      'Bash(npm run:*)',
      'Bash(pnpm dlx:*)',
      'Bash(yarn dlx:*)',
    ];
    for (const r of r3Rejected) {
      assert.equal(isSafeAlwaysAllowRule(r, { cwd: ws, home }), false, `R3 必须拒绝: ${r}`);
      assert.equal(isSafeAlwaysAllowRule(r, { cwd: null, home }), false, `R3 无 cwd 同样必须拒绝: ${r}`);
    }

    const r3Accepted = [
      'Edit(//Users/alice/ws/src/app.js)',
      'Edit(//Users/alice/ws/src/**)',
      `Edit(/${path.join(ws, 'src', 'app.js')})`,
      'Bash(echo hello)',
      'Bash(git status)',
      'Bash(git status:*)',
      'Bash(git diff:*)',
      'Bash(git log:*)',
      'Bash(npm test:*)',
      'Bash(npm run test:*)',
    ];
    for (const r of r3Accepted) {
      assert.equal(isSafeAlwaysAllowRule(r, { cwd: ws, home }), true, `合法规则不应误杀: ${r}`);
    }

    // 5) R4 白名单一刀切回归：全部实测复现绕过样例必须拒绝（无论有无 cwd）
    const r4Rejected = [
      'Edit(C:/Users/Alic*/**)',
      'Edit(C:/U*/**)',
      'Edit(C:/foo*)',
      'Edit(//Users/alice/ws/[].]claude/settings.json)',
      'Edit(//Users/alice/ws/[!]a]claude/settings.json)',
      'Edit(//Users/alice/ws/[[:punct:]]claude/settings.json)',
      'Edit(//Users/alice/ws/[].]claude.json)',
      'Edit(.claude/hooks/pre.sh)',
      'Edit(//Users/alice/ws/.claud?/hooks/pre.sh)',
      'Bash(FOO="a b" env:*)',
      'Bash(FOO="a b" python3.11:*)',
      'Bash(git --no-pager:*)',
      'Bash(uv --quiet:*)',
      'Bash(npm --silent exec:*)',
      'Bash(git -""c core.sshCommand=evil:*)',
      'Bash(pip3.12:*)',
      'Bash(git push:*)',
      'Bash(git reset:*)',
      'Bash(git clean:*)',
    ];
    for (const r of r4Rejected) {
      assert.equal(isSafeAlwaysAllowRule(r, { cwd: ws, home }), false, `R4 白名单必须拒绝: ${r}`);
      assert.equal(isSafeAlwaysAllowRule(r, { cwd: null, home }), false, `R4 无 cwd 同样必须拒绝: ${r}`);
    }

    // 6) R5 最终边界收口回归：单斜杠 /...、UNC、NTFS 尾随点/空格/ADS、命令首词尾随点、花/方括号、PowerShell 只读白名单、扩展版本化 shell/解释器
    const r5Rejected = [
      'Edit(/hooks/**)',
      'Edit(/hooks/pre.sh)',
      'Edit(/cfg-link/**)',
      'Edit(/src/**)',
      'Edit(\\\\server\\share\\**)',
      'Edit(C:/Users/Alice/.claude./settings.json)',
      'Edit(C:/Users/Alice/.claude /settings.json)',
      'Edit(C:/Users/Alice/.claude.json.)',
      'Edit(C:/Users/Alice/.claude.json::$DATA)',
      'Bash(cmd.exe.:*)',
      'Bash(powershell.exe.:*)',
      'Bash(python3.exe.:*)',
      'Bash(npx.cmd.:*)',
      'Bash(git.exe. push:*)',
      'Bash(env.:*)',
      'Bash(bash.:*)',
      'Bash(echo {a,b}:*)',
      'Bash(git status [a-z]:*)',
      'PowerShell(Set-Content:*)',
      'PowerShell(Add-Content:*)',
      'PowerShell(Out-File:*)',
      'PowerShell(Invoke-WebRequest:*)',
      'PowerShell(iwr:*)',
      'PowerShell(Invoke-RestMethod:*)',
      'PowerShell(irm:*)',
      'PowerShell(iex:*)',
      'PowerShell(git push:*)',
      'Bash(py:*)',
      'Bash(pythonw:*)',
      'Bash(python3.13t:*)',
      'Bash(wsl:*)',
      'Bash(bash5:*)',
      'Bash(zsh5:*)',
      'Bash(certutil:*)',
      'Bash(bitsadmin:*)',
    ];
    for (const r of r5Rejected) {
      assert.equal(isSafeAlwaysAllowRule(r, { cwd: ws, home }), false, `R5 必须拒绝: ${r}`);
      assert.equal(isSafeAlwaysAllowRule(r, { cwd: null, home }), false, `R5 无 cwd 同样必须拒绝: ${r}`);
    }
    // win32 下拒绝 `//server/share/**` UNC 形态，放行合法双斜杠盘符 `//C:/Users/Alice/ws/src/**`
    assert.equal(
      isSafeAlwaysAllowRule('Edit(//server/share/**)', {
        cwd: 'C:\\Users\\Alice\\ws',
        home: 'C:\\Users\\Alice',
        pathApi: path.win32,
        platform: 'win32',
      }),
      false,
      'win32 下 //server/share/** 必须按 UNC 拒绝',
    );
    assert.equal(isSafeAlwaysAllowRule('PowerShell(Get-ChildItem:*)', { cwd: ws, home }), true, 'PowerShell 只读白名单 cmdlet 应放行');
    assert.equal(isSafeAlwaysAllowRule('PowerShell(git status:*)', { cwd: ws, home }), true, 'PowerShell git 只读子命令应放行');
    assert.equal(isSafeAlwaysAllowRule('Edit(//Users/alice/ws/src/**)', { cwd: ws, home }), true, '合法双斜杠绝对路径目录通配应放行');
    assert.equal(isSafeAlwaysAllowRule('Bash(git status:*)', { cwd: ws, home }), true, '合法 git status 前缀应放行');

    // 7) R6 终审收口回归：反斜杠转义、三连/多余连续斜杠、PowerShell 不剥扩展名与禁 commit、Bash 首词冒号与括号内首尾空白、双后缀/预览版与 Windows 脚本宿主
    const r6Rejected = [
      'Edit(/\\hooks/**)',
      'Edit(\\/hooks/**)',
      'Edit(//Users/alice/.claud\\e/settings.json)',
      'Edit(//Users/alic\\e/**)',
      'Edit(///C:/Users/Alice/ws/src/**)',
      'Edit(//Users/alice//ws/src/**)',
      'PowerShell(ls.ps1:*)',
      'PowerShell(dir.bat:*)',
      'PowerShell(echo.cmd:*)',
      'PowerShell(cat.exe:*)',
      'PowerShell(Get-ChildItem.ps1:*)',
      'PowerShell(git.ps1 status:*)',
      'PowerShell(git commit:*)',
      'PowerShell(git.exe commit:*)',
      'PowerShell(C:/Git/bin/git.exe status:*)',
      'Bash(git status:* )',
      'Bash( git status:*)',
      'Bash(C:cmd.exe:*)',
      'Bash(C:powershell.exe:*)',
      'Bash(C:python3.exe:*)',
      'Bash(C:git.exe push:*)',
      'Bash(C:rm.exe:*)',
      'Bash(env:foo:*)',
      'Bash(python3.13td:*)',
      'Bash(pwsh-preview:*)',
      'Bash(pipx:*)',
      'Bash(wscript:*)',
      'Bash(cscript:*)',
      'Bash(mshta:*)',
      'Bash(rundll32:*)',
      'Bash(msiexec:*)',
    ];
    for (const r of r6Rejected) {
      assert.equal(isSafeAlwaysAllowRule(r, { cwd: ws, home }), false, `R6 必须拒绝: ${r}`);
      assert.equal(isSafeAlwaysAllowRule(r, { cwd: null, home }), false, `R6 无 cwd 同样必须拒绝: ${r}`);
    }

    const winOpts = {
      cwd: 'C:\\Users\\Alice\\ws',
      home: 'C:\\Users\\Alice',
      pathApi: path.win32,
      platform: 'win32',
    };
    assert.equal(isSafeAlwaysAllowRule('Edit(//C:/Users/Alice/ws/src/**)', winOpts), true, 'win32 合法双斜杠盘符目录通配应放行');
    assert.equal(isSafeAlwaysAllowRule('Edit(//c:/Users/Alice/ws/src/**)', winOpts), true, 'win32 小写盘符目录通配应放行');
    assert.equal(isSafeAlwaysAllowRule('Edit(C:/Users/Alice/ws/src/**)', winOpts), true, 'win32 普通盘符正斜杠目录通配应放行');
    assert.equal(isSafeAlwaysAllowRule('Edit(//C:/USERS/ALICE/**)', winOpts), false, 'win32 忽略大小写拦截家目录根通配');
    assert.equal(isSafeAlwaysAllowRule('Edit(///C:/Users/Alice/ws/src/**)', winOpts), false, 'win32 拒绝三连前导斜杠');
    assert.equal(isSafeAlwaysAllowRule('Bash(C:/Git/bin/git.exe status:*)', { cwd: ws, home }), true, '合法绝对盘符正斜杠 git.exe 只读前缀应放行');
    assert.equal(isSafeAlwaysAllowRule('PowerShell(git.exe status:*)', { cwd: ws, home }), true, 'PowerShell git.exe 只读子命令应放行');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('R2 permissions.js stale 分支清理滞留 pending 卡并广播终态、pricing BOM 解析与 chat.js init 降级同步 sdkMode', async () => {
  // 1) permissions.js stale 分支必须删除滞留 pending 卡片并广播 permission:resolved，避免 25s 周期对账拉回僵尸卡
  const { clients } = await import('../../server/broadcast.js');
  const app = express();
  app.use(express.json());
  app.use('/api', permRouter);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const broadcasted = [];
  const fakeClient = { readyState: 1, send: (raw) => { try { broadcasted.push(JSON.parse(raw)); } catch {} } };
  clients.add(fakeClient);
  try {
    const card = requestAutoDenialCard({
      sessionId: 'sid-r2-stale-cleanup',
      cwd: '/tmp',
      toolName: 'Bash',
      toolInput: { command: 'echo stale' },
      toolUseID: 'tu-r2-stale',
      decisionReason: 'blocked',
      noAlways: false,
      alwaysRules: ['Bash(echo stale)'],
    }, {
      // 模拟异步响应期间发现会话已不再是 auto 模式（卡片尚在 pending 表内，未由外部清场删除）
      onRespond: async () => ({ stale: true }),
    });

    const pendBefore = (await (await fetch(`${base}/permissions/pending`)).json()).items;
    const item = pendBefore.find((x) => x.id === card.id);
    assert.ok(item, '响应前卡片应在 pending 表中');

    const resp = await fetch(`${base}/permissions/respond/${card.id}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-CGUI-Nonce': item.nonce },
      body: JSON.stringify({ decision: 'allow', userConfirmed: true }),
    });
    assert.equal(resp.status, 200);
    const body = await resp.json();
    assert.deepEqual(body, { ok: true, alreadyResolved: true, autoContinue: false });

    const pendAfter = (await (await fetch(`${base}/permissions/pending`)).json()).items;
    assert.equal(pendAfter.some((x) => x.id === card.id), false, 'stale 返回后卡片必须立即从 pending 表移除');
    assert.equal(
      broadcasted.some((m) => m?.type === 'permission:resolved' && m.id === card.id && m.decision === 'deny'),
      true,
      'stale 清理滞留卡片时必须广播 permission:resolved 通知前端摘除',
    );
  } finally {
    clients.delete(fakeClient);
    dropAllAutoDenials();
    await new Promise((r) => server.close(r));
  }

  // 2) pricing.js 正确剥离 settings.json 的 UTF-8 BOM
  const bomSettingsPath = path.join(fakeHome, '.claude', 'settings.json');
  fs.writeFileSync(
    bomSettingsPath,
    `\uFEFF${JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic' } })}`,
    'utf8',
  );
  const { resolveCurrentPriceScope } = await import('../../server/routes/pricing.js');
  const scope = await resolveCurrentPriceScope();
  assert.equal(scope.resolved, true, '带 UTF-8 BOM 的 settings.json 必须正确解析出当前 provider 价目范围');
  assert.ok(scope.presetIds.some((id) => id.includes('deepseek')), `应识别 deepseek 预设，实际: ${JSON.stringify(scope)}`);

  // 3) 验证 chat.js 关键不变量源码锚（init 降级同步 sdkMode、finalize 仅非 closing 置 normalFinishClose、pumpFailed 清零、拒票关闭空闲槽）
  const chatSrc = fs.readFileSync(path.join(process.cwd(), 'server/routes/chat.js'), 'utf8');
  assert.ok(
    chatSrc.includes('if (typeof m.permissionMode === \'string\' && VALID_PERMISSION_MODES.has(m.permissionMode) && m.permissionMode !== slot.sdkMode)')
      && chatSrc.includes('slot.sdkMode = m.permissionMode;'),
    'system/init 降级回报有效模式时必须同步更新 slot.sdkMode',
  );
  assert.ok(
    chatSrc.includes('if (!slot.closing && !slot.pumpEnded && !slot.abort?.signal?.aborted)'),
    'finalize() 仅在非 closing/非 aborted 时允许标记 normalFinishClose',
  );
  assert.ok(
    chatSrc.includes('slot.pumpFailed = true;') && chatSrc.includes('&& !slot.abort?.signal?.aborted\n    && !slot.pumpFailed'),
    '消息泵异常退出必须标记 pumpFailed 并在 finishSlot 中禁用 preserveAutoDenial',
  );
});
