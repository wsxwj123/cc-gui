// r373-fork-worktree-choice 后端 API 纯黑盒验收测试（16 条：R373-A01 – R373-A16）
// 仅依据 .devflow/r373-fork-worktree-choice-接口.md，零项目内部模块导入、零源码读取。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  startIsolatedServer,
  httpRaw,
  runGit,
  initGitRepo,
  gitHeadSha,
  listGitBranches,
  listDirSafe,
  encodeProjectHash,
  assertErrorEnvelope,
  assertNoSensitiveLeak,
  assertNoStoreHeader,
  newUuid,
  sleep,
  waitFor,
  UUID_RE,
  SHA40_RE,
} from './helpers/harness.mjs';

const srv = await startIsolatedServer({ tag: 'api-main' });

after(async () => {
  await srv.stop();
});

const q = (v) => encodeURIComponent(v);

function threeRoundTurns() {
  return [
    { q: '第一问：初始化上下文', a: '第一答：已完成准备' },
    { q: '第二问：处理核心变更', a: '第二答：核心逻辑已验证' },
    { q: '第三问：收尾检查', a: '第三答：收尾完成' },
  ];
}

function readSseUntilDone(srvInst, pid, timeoutMs = 20_000) {
  return (async () => {
    const events = [];
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetch(`${srvInst.base}/api/chat/${encodeURIComponent(pid)}/stream`, { signal: ctrl.signal });
      assert.equal(r.status, 200, `SSE 流应返 200，实际 ${r.status}`);
      const reader = r.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const raw = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const data = raw.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n');
          if (!data) continue;
          try {
            const parsed = JSON.parse(data);
            events.push(parsed);
            if (parsed?.type === 'done' || parsed?.type === 'result') {
              return events;
            }
          } catch { /* 忽略非 JSON 行 */ }
        }
      }
      return events;
    } finally {
      clearTimeout(timer);
      try { ctrl.abort(); } catch { /* 忽略 */ }
    }
  })();
}

test('R373-A01 [清单#1] 原位分叉向后兼容：不传 mode 与显式 in-place 返回精确单键，既有错误逐字不变', async () => {
  const ws = srv.createWorkspace('a01-compat', { initGit: true, withCommit: true, trusted: true });
  const src = srv.seedSession(ws, { title: 'A01 兼容会话', turns: threeRoundTurns() });
  const srcBytes = fs.readFileSync(src.file);
  const beforeFiles = listDirSafe(ws.pDir);

  // 1) 不传 mode 与 worktree
  const rDefault = await srv.api('POST', '/api/fork', { sessionId: src.sid, projectHash: ws.hash });
  assert.equal(rDefault.status, 200, `默认原位分叉应返 200: ${rDefault.text}`);
  assert.deepEqual(Object.keys(rDefault.json || {}), ['newSessionId'], '原位分叉响应体须严格只含 newSessionId');
  assert.match(rDefault.json.newSessionId, UUID_RE);
  assert.notEqual(rDefault.json.newSessionId, src.sid);
  assert.ok(fs.existsSync(path.join(ws.pDir, `${rDefault.json.newSessionId}.jsonl`)));

  // 2) 显式 mode: 'in-place'
  const rInPlace = await srv.api('POST', '/api/fork', { sessionId: src.sid, projectHash: ws.hash, mode: 'in-place' });
  assert.equal(rInPlace.status, 200, `显式 in-place 分叉应返 200: ${rInPlace.text}`);
  assert.deepEqual(Object.keys(rInPlace.json || {}), ['newSessionId']);
  assert.match(rInPlace.json.newSessionId, UUID_RE);

  // 3) 既有原位分叉错误体逐字不变
  const badCases = [
    ['缺 sessionId', { projectHash: ws.hash }, 400, { error: 'sessionId and projectHash required' }],
    ['非法 sessionId', { sessionId: 'not-uuid', projectHash: ws.hash }, 400, { error: 'invalid sessionId' }],
    ['非法 upToUuid', { sessionId: src.sid, projectHash: ws.hash, upToUuid: 'bad' }, 400, { error: 'invalid upToUuid' }],
    ['非法 projectHash', { sessionId: src.sid, projectHash: '../escape' }, 400, { error: 'invalid projectHash' }],
    ['非法 title', { sessionId: src.sid, projectHash: ws.hash, title: 123 }, 400, { error: 'invalid title' }],
    ['会话不存在', { sessionId: newUuid(), projectHash: ws.hash }, 404, { error: 'session file not found' }],
    ['锚点不存在', { sessionId: src.sid, projectHash: ws.hash, upToUuid: newUuid() }, 404, { error: 'upToUuid not found in session' }],
  ];
  for (const [label, payload, expectedStatus, expectedJson] of badCases) {
    const res = await srv.api('POST', '/api/fork', payload);
    assert.equal(res.status, expectedStatus, `${label}: 期望 ${expectedStatus}，实际 ${res.status} (${res.text})`);
    assert.deepEqual(res.json, expectedJson, `${label}: 既有错误体须逐字不变`);
  }

  // 4) 空会话与旧分支 409 逐字不变
  const emptySess = srv.seedSession(ws, {
    title: 'A01 空会话',
    customLines: [{ type: 'custom-title', customTitle: 'A01 空会话', sessionId: 'empty' }],
  });
  const rEmpty = await srv.api('POST', '/api/fork', { sessionId: emptySess.sid, projectHash: ws.hash });
  assert.equal(rEmpty.status, 409);
  assert.equal(rEmpty.json?.code, 'SESSION_EMPTY');

  assert.ok(fs.readFileSync(src.file).equals(srcBytes), '源会话记录文件须逐字节不变');
  assert.equal(listDirSafe(ws.pDir).length, beforeFiles.length + 3, '仅应新增 2 个原位分叉会话与 1 个空夹具');
});

test('R373-A02 [清单#2] 整会话独立分支分叉：返回 40 位 baseHead、同级容器、断连不误清理与 forFork 精确单值约定', async () => {
  const ws = srv.createWorkspace('a02-full', { initGit: true, withCommit: true, trusted: true });
  const head = gitHeadSha(ws.cwd);
  const readmeBefore = fs.readFileSync(path.join(ws.cwd, 'README.md'));
  const src = srv.seedSession(ws, { title: 'A02 整会话独立分叉', turns: threeRoundTurns() });
  const srcBytes = fs.readFileSync(src.file);

  // 1) forFork 缺省或非精确单值字符串 "1" 时不追加扩展字段
  for (const qs of ['', '&forFork=true', '&forFork=2', '&forFork=01', '&forFork=1&forFork=1']) {
    const sr = await srv.api('GET', `/api/worktree/session-summary?cwd=${q(ws.cwd)}${qs}`);
    assert.equal(sr.status, 200, `session-summary(${qs}) 应返 200: ${sr.text}`);
    assert.equal('canForkWorktree' in (sr.json || {}), false, `非精确 forFork=1 (${qs}) 不得追加 canForkWorktree`);
    assert.equal('forkWorktreeDisabledReason' in (sr.json || {}), false, `非精确 forFork=1 (${qs}) 不得追加 forkWorktreeDisabledReason`);
  }

  // 2) 精确 forFork=1 返回完整可用能力字段
  const probe = await srv.api('GET', `/api/worktree/session-summary?cwd=${q(ws.cwd)}&forFork=1`);
  assert.equal(probe.status, 200, `forFork=1 应返 200: ${probe.text}`);
  assert.equal(probe.json?.canForkWorktree, true, `已提交已信任仓库应 canForkWorktree=true: ${probe.text}`);
  assert.equal(probe.json?.forkWorktreeDisabledReason, null);
  assert.equal(probe.json?.hasHead, true);
  assert.equal(probe.json?.dirtyFileCount, 0);

  // 3) 使用 Connection: close 发请求，验证正常返回后连接关闭不会触发任何误清理
  const rawRes = await httpRaw(srv.port, {
    method: 'POST',
    path: '/api/fork',
    body: { sessionId: src.sid, projectHash: ws.hash, mode: 'worktree' },
    headers: { Connection: 'close' },
  });
  assert.equal(rawRes.status, 200, `mode=worktree 应返 200，实际 ${rawRes.status}: ${rawRes.text}`);
  const data = rawRes.json;
  assert.match(String(data?.newSessionId || ''), UUID_RE);
  assert.notEqual(data.newSessionId, src.sid);
  assert.ok(typeof data.projectHash === 'string' && data.projectHash.length > 0);
  assert.equal(data.projectHash, encodeProjectHash(data.projectPath));
  assert.equal(data.projectPath, data.worktree?.path);
  assert.equal(data.worktree?.root, ws.cwd);
  assert.match(String(data.worktree?.branch || ''), /^gui\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
  assert.match(String(data.worktree?.baseHead || ''), SHA40_RE);
  assert.equal(data.worktree.baseHead, head, 'baseHead 须等于源工作树当前 HEAD');
  assert.equal(path.dirname(data.worktree.path), `${ws.cwd}-worktrees`, '新工作树应位于主仓同级工作树容器目录');

  // 等待 350ms 确认连接关闭后无异步误清理
  await sleep(350);
  assert.equal(fs.existsSync(data.worktree.path), true, '断连后新工作树目录不得被误清理');
  assert.ok(listGitBranches(ws.cwd).includes(data.worktree.branch), '断连后新建分支不得被误清理');
  const newProjDir = path.join(srv.home, '.claude', 'projects', data.projectHash);
  const newSessFile = path.join(newProjDir, `${data.newSessionId}.jsonl`);
  assert.equal(fs.existsSync(newSessFile), true, '断连后新会话文件不得被误清理');
  assert.equal(fs.existsSync(path.join(ws.pDir, `${data.newSessionId}.jsonl`)), false, '独立分支分叉不得在源项目目录留副本');
  assert.ok(fs.readFileSync(path.join(ws.cwd, 'README.md')).equals(readmeBefore), '源工作区文件须逐字节不变');
  assert.ok(fs.readFileSync(src.file).equals(srcBytes), '源会话记录文件须逐字节不变');

  const expectedTokens = [
    'user:第一问：初始化上下文', 'assistant:第一答：已完成准备',
    'user:第二问：处理核心变更', 'assistant:第二答：核心逻辑已验证',
    'user:第三问：收尾检查', 'assistant:第三答：收尾完成',
  ];
  assert.deepEqual(await srv.historyTokens(data.projectHash, data.newSessionId), expectedTokens);
});

test('R373-A03 [清单#3] 消息锚点独立分支分叉：精确截断至锚点所在回合且仅归属新工作树项目', async () => {
  const ws = srv.createWorkspace('a03-anchor', { initGit: true, withCommit: true, trusted: true });
  const src = srv.seedSession(ws, { title: 'A03 锚点分叉', turns: threeRoundTurns() });
  const expectFirst2 = [
    'user:第一问：初始化上下文', 'assistant:第一答：已完成准备',
    'user:第二问：处理核心变更', 'assistant:第二答：核心逻辑已验证',
  ];

  // 分别用第 2 轮用户消息与助手消息作锚点
  for (const [label, anchor] of [['Q2', src.uuids[1].uId], ['A2', src.uuids[1].aId]]) {
    const r = await srv.api('POST', '/api/fork', {
      sessionId: src.sid,
      projectHash: ws.hash,
      upToUuid: anchor,
      mode: 'worktree',
    });
    assert.equal(r.status, 200, `${label} 锚点独立分叉应返 200: ${r.text}`);
    assert.deepEqual(await srv.historyTokens(r.json.projectHash, r.json.newSessionId), expectFirst2, `${label} 应精确截断至第 2 轮结束`);
    assert.equal(fs.existsSync(path.join(ws.pDir, `${r.json.newSessionId}.jsonl`)), false, `${label} 新会话不得出现在源项目下`);
    const newProjFile = path.join(srv.home, '.claude', 'projects', r.json.projectHash, `${r.json.newSessionId}.jsonl`);
    assert.equal(fs.existsSync(newProjFile), true, `${label} 新会话必须仅写入新工作树项目目录`);
  }
});

test('R373-A04 [清单#4] 跨工作树历史与原生恢复一致：项目列表可见、--resume 隔离写盘及迁徙缺 cwd 会话准确归属', async () => {
  const ws = srv.createWorkspace('a04-history', { initGit: true, withCommit: true, trusted: true });
  const src = srv.seedSession(ws, { title: 'A04 跨树续接', turns: threeRoundTurns() });

  const fk = await srv.api('POST', '/api/fork', {
    sessionId: src.sid,
    projectHash: ws.hash,
    mode: 'worktree',
    worktree: { name: 'a04-resume' },
  });
  assert.equal(fk.status, 200, `分叉应返 200: ${fk.text}`);
  const { newSessionId, projectHash: wtHash, worktree: wt } = fk.json;

  // 1) 新工作树项目在项目列表中识别为独立 worktree 项目，会话列表可见并含独立分支信息
  const pRes = await srv.api('GET', '/api/projects');
  assert.equal(pRes.status, 200);
  const projArr = Array.isArray(pRes.json) ? pRes.json : (Array.isArray(pRes.json?.projects) ? pRes.json.projects : []);
  const wtProj = projArr.find((p) => p?.hash === wtHash || p?.path === wt.path || p?.cwd === wt.path);
  assert.ok(wtProj, `项目列表应包含新工作树项目 (${wt.path})`);
  assert.equal(Boolean(wtProj.isWorktree || wtProj.worktreeBranch), true, '新项目应识别为独立工作树项目');

  const sRes = await srv.api('GET', `/api/projects/${q(wtHash)}/sessions`);
  assert.equal(sRes.status, 200);
  const sessions = Array.isArray(sRes.json) ? sRes.json : (sRes.json?.sessions || []);
  const targetSess = sessions.find((x) => x.sessionId === newSessionId);
  assert.ok(targetSess, '新工作树会话列表应包含分叉会话');
  assert.equal(targetSess.isWorktree, true, '新会话条目须标明 isWorktree: true');
  assert.equal(targetSess.worktreeBranch, 'gui/a04-resume');

  // 2) 以新工作树路径继续对话（原生 --resume 语义），文件修改仅落新工作树、源目录零变化
  srv.clearCliLogs();
  const chatRes = await srv.api('POST', '/api/chat', {
    sessionId: newSessionId,
    cwd: wt.path,
    prompt: 'R373_WRITE_FILE:fork-only.txt',
    permissionMode: 'default',
    model: 'claude-sonnet-4-6',
  });
  assert.equal(chatRes.status, 200, `在新工作树续接对话应返 200: ${chatRes.text}`);
  await readSseUntilDone(srv, chatRes.json.pid);
  const spawnLog = srv.readCliLogs().find((e) => e.kind === 'spawn' && e.sid === newSessionId);
  assert.ok(spawnLog, '假 CLI 应收到新工作树续接调用');
  assert.equal(spawnLog.resumeSid, newSessionId, '应通过 --resume <newSessionId> 原生恢复');
  assert.equal(spawnLog.cwd, wt.path, 'CLI 工作目录必须为新工作树路径');
  assert.equal(fs.existsSync(path.join(wt.path, 'fork-only.txt')), true, '写入文件须落在新工作树');
  assert.equal(fs.existsSync(path.join(ws.cwd, 'fork-only.txt')), false, '源工作树不得被改动');

  // 3) 迁徙历史会话（JSONL 行全部缺失 cwd，仅 .cgui-meta.json 登记当前目录）
  const migrated = srv.seedSession(ws, { title: 'A04 迁徙缺 cwd 会话', turns: threeRoundTurns(), omitCwd: true });
  const fkMig = await srv.api('POST', '/api/fork', { sessionId: migrated.sid, projectHash: ws.hash, mode: 'worktree' });
  assert.equal(fkMig.status, 200, `迁徙缺 cwd 会话应能准确归属新工作树: ${fkMig.text}`);
  assert.equal(fkMig.json?.worktree?.root, ws.cwd);
  assert.ok(fs.existsSync(path.join(srv.home, '.claude', 'projects', fkMig.json.projectHash, `${fkMig.json.newSessionId}.jsonl`)));
});

test('R373-A05 [清单#5] 自定义名称与非法参数拦截：保留名（含多扩展名）及冲突选项全返 400 且零残留', async () => {
  const ws = srv.createWorkspace('a05-names', { initGit: true, withCommit: true, trusted: true });
  const src = srv.seedSession(ws, { title: 'A05 命名校验', turns: threeRoundTurns() });

  // 1) 合法自定义名称
  const okCustom = await srv.api('POST', '/api/fork', {
    sessionId: src.sid,
    projectHash: ws.hash,
    mode: 'worktree',
    worktree: { name: 'feat_alpha.1' },
  });
  assert.equal(okCustom.status, 200, `合法名称应返 200: ${okCustom.text}`);
  assert.equal(okCustom.json?.worktree?.branch, 'gui/feat_alpha.1');
  assert.equal(path.basename(okCustom.json?.worktree?.path || ''), 'feat_alpha.1');

  // 2) name 为 null 自动命名且不冲突
  const okNull = await srv.api('POST', '/api/fork', {
    sessionId: src.sid,
    projectHash: ws.hash,
    mode: 'worktree',
    worktree: { name: null },
  });
  assert.equal(okNull.status, 200, `name: null 应自动命名并返 200: ${okNull.text}`);
  assert.notEqual(okNull.json?.worktree?.path, okCustom.json.worktree.path);

  const branchesBefore = listGitBranches(ws.cwd);
  const wtContainer = `${ws.cwd}-worktrees`;
  const containerBefore = listDirSafe(wtContainer);
  const projFilesBefore = listDirSafe(ws.pDir);

  // 3) 非法 mode
  for (const badMode of ['branch', 'WORKTREE', 123, null]) {
    const r = await srv.api('POST', '/api/fork', { sessionId: src.sid, projectHash: ws.hash, mode: badMode });
    assertErrorEnvelope(r, 400, 'INVALID_FORK_MODE', srv.home, `mode=${JSON.stringify(badMode)}`);
  }

  // 4) 非法 worktree 对象（含未知键 / 与 in-place 冲突 / 非对象）
  const badOptions = [
    ['in-place 带 worktree', { mode: 'in-place', worktree: { name: 'abc' } }],
    ['省略 mode 带 worktree', { worktree: { name: 'abc' } }],
    ['worktree 含未知键', { mode: 'worktree', worktree: { name: 'abc', base: 'main' } }],
    ['worktree 为数组', { mode: 'worktree', worktree: [] }],
    ['worktree 为字符串', { mode: 'worktree', worktree: 'abc' }],
  ];
  for (const [label, extra] of badOptions) {
    const r = await srv.api('POST', '/api/fork', { sessionId: src.sid, projectHash: ws.hash, ...extra });
    assertErrorEnvelope(r, 400, 'INVALID_WORKTREE_OPTIONS', srv.home, label);
  }

  // 5) 非法 worktree.name（含空白、..、尾点、.lock、单/多扩展名 Windows 保留设备名）
  const badNames = [
    '', '   ', 123, 'has space', '-leading-dash', '.leading-dot',
    'a..b', 'enddot.', 'bad.lock', 'BAD.LOCK', 'a/b',
    'CON', 'con.txt', 'CON.a.b', 'NUL.foo', 'PRN.1.2', 'AUX.tar.gz', 'COM1.x.y', 'LPT9.bar',
  ];
  for (const badName of badNames) {
    const r = await srv.api('POST', '/api/fork', {
      sessionId: src.sid,
      projectHash: ws.hash,
      mode: 'worktree',
      worktree: { name: badName },
    });
    assertErrorEnvelope(r, 400, 'INVALID_WORKTREE_NAME', srv.home, `name=${JSON.stringify(badName)}`);
  }

  assert.deepEqual(listGitBranches(ws.cwd), branchesBefore, '非法参数被拒不得创建任何本地分支');
  assert.deepEqual(listDirSafe(wtContainer), containerBefore, '非法参数被拒不得创建任何工作树目录');
  assert.deepEqual(listDirSafe(ws.pDir), projFilesBefore, '非法参数被拒不得创建任何新会话文件');
});

test('R373-A06 [清单#6] 已有独立工作树内再次分叉：防套娃平级创建且 baseHead 锚定当前工作树 HEAD', async () => {
  const mainRepo = srv.createWorkspace('a06-main', { initGit: true, withCommit: true, trusted: true });
  const mainOldHead = gitHeadSha(mainRepo.cwd);
  const mainSess = srv.seedSession(mainRepo, { title: 'A06 主仓会话', turns: threeRoundTurns() });

  const first = await srv.api('POST', '/api/fork', {
    sessionId: mainSess.sid,
    projectHash: mainRepo.hash,
    mode: 'worktree',
    worktree: { name: 'a06-first' },
  });
  assert.equal(first.status, 200);
  const firstWtPath = first.json.worktree.path;

  // 在第一棵工作树内产生新提交，使其 HEAD 领先主仓旧提交
  fs.writeFileSync(path.join(firstWtPath, 'child-commit.txt'), 'from first worktree\n');
  runGit(firstWtPath, ['add', 'child-commit.txt']);
  runGit(firstWtPath, ['commit', '-q', '-m', 'advance child worktree']);
  const firstWtHead = gitHeadSha(firstWtPath);
  assert.notEqual(firstWtHead, mainOldHead);

  const second = await srv.api('POST', '/api/fork', {
    sessionId: first.json.newSessionId,
    projectHash: first.json.projectHash,
    mode: 'worktree',
    worktree: { name: 'a06-second' },
  });
  assert.equal(second.status, 200, `派生树内再分叉应返 200: ${second.text}`);
  const secondWt = second.json.worktree;
  assert.equal(secondWt.root, mainRepo.cwd, 'root 应归拢至主仓');
  assert.equal(path.dirname(secondWt.path), path.dirname(firstWtPath), '新工作树须与第一棵平级，严禁套娃');
  assert.equal(secondWt.path.startsWith(`${firstWtPath}${path.sep}`), false, '不得嵌套在源工作树目录内部');
  assert.equal(secondWt.baseHead, firstWtHead, 'baseHead 须锚定源工作树当前 HEAD 而非主仓旧提交');
  assert.equal(fs.existsSync(path.join(secondWt.path, 'child-commit.txt')), true, '新工作树须包含源工作树最新提交文件');
});

test('R373-A07 [清单#7] 锚点不存在与旧分支失败全量同步回滚：零目录/分支/项目/临时文件残留', async () => {
  const ws = srv.createWorkspace('a07-rollback', { initGit: true, withCommit: true, trusted: true });
  const keepSess = srv.seedSession(ws, { title: 'A07 既有保留会话', turns: [{ q: '保留问', a: '保留答' }] });

  // 构造带已回退旧分支的会话
  const sid = newUuid();
  const q1 = newUuid();
  const a1 = newUuid();
  const q2old = newUuid();
  const a2old = newUuid();
  const q2new = newUuid();
  const a2new = newUuid();
  const base = { sessionId: sid, cwd: ws.cwd, version: '2.1.358', userType: 'external', isSidechain: false, gitBranch: '' };
  const branched = srv.seedSession(ws, {
    sid,
    title: 'A07 分支回退会话',
    customLines: [
      { type: 'custom-title', customTitle: 'A07 分支回退会话', sessionId: sid },
      { ...base, parentUuid: null, type: 'user', uuid: q1, timestamp: new Date().toISOString(), message: { role: 'user', content: 'Q1' } },
      { ...base, parentUuid: q1, type: 'assistant', uuid: a1, timestamp: new Date().toISOString(), message: { id: 'm1', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', stop_reason: 'end_turn', content: [{ type: 'text', text: 'A1' }] } },
      { ...base, parentUuid: a1, type: 'user', uuid: q2old, timestamp: new Date().toISOString(), message: { role: 'user', content: 'Q2-OLD' } },
      { ...base, parentUuid: q2old, type: 'assistant', uuid: a2old, timestamp: new Date().toISOString(), message: { id: 'm2', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', stop_reason: 'end_turn', content: [{ type: 'text', text: 'A2-OLD' }] } },
      { ...base, parentUuid: a1, type: 'user', uuid: q2new, timestamp: new Date().toISOString(), message: { role: 'user', content: 'Q2-NEW' } },
      { ...base, parentUuid: q2new, type: 'assistant', uuid: a2new, timestamp: new Date().toISOString(), message: { id: 'm3', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', stop_reason: 'end_turn', content: [{ type: 'text', text: 'A2-NEW' }] } },
    ],
  });

  const branchesBefore = listGitBranches(ws.cwd);
  const projRoot = path.join(srv.home, '.claude', 'projects');
  const projectsBefore = listDirSafe(projRoot);
  const wtContainer = `${ws.cwd}-worktrees`;

  // 1) 不存在的 upToUuid → 404
  const rMissing = await srv.api('POST', '/api/fork', {
    sessionId: branched.sid,
    projectHash: ws.hash,
    upToUuid: newUuid(),
    mode: 'worktree',
    worktree: { name: 'a07-miss' },
  });
  assert.equal(rMissing.status, 404, `不存在锚点应返 404: ${rMissing.text}`);
  assert.equal(fs.existsSync(path.join(wtContainer, 'a07-miss')), false, '返回 404 时新建工作树目录须已同步回滚');
  assert.equal(listGitBranches(ws.cwd).includes('gui/a07-miss'), false, '返回 404 时新建分支须已同步回滚');
  assert.deepEqual(listDirSafe(projRoot), projectsBefore, '返回 404 时不得残留新建目标项目目录');

  // 2) 旧分支锚点 → 409 FORK_ANCHOR_OFF_BRANCH
  const rOff = await srv.api('POST', '/api/fork', {
    sessionId: branched.sid,
    projectHash: ws.hash,
    upToUuid: a2old,
    mode: 'worktree',
    worktree: { name: 'a07-off' },
  });
  assertErrorEnvelope(rOff, 409, 'FORK_ANCHOR_OFF_BRANCH', srv.home, '旧分支锚点');
  assert.equal(fs.existsSync(path.join(wtContainer, 'a07-off')), false, '返回 409 时新建工作树目录须已同步回滚');
  assert.deepEqual(listGitBranches(ws.cwd), branchesBefore, '返回 409 时不得残留新建分支');
  assert.deepEqual(listDirSafe(projRoot), projectsBefore, '返回 409 时不得残留新建目标项目目录');
  assert.equal(listDirSafe(ws.pDir).some((n) => n.endsWith('.forking')), false, '不得残留 .forking 临时文件');

  // 3) 主仓信任状态与既有其他会话不受影响
  const trustAfter = await srv.api('GET', `/api/worktree/session-summary?cwd=${q(ws.cwd)}&forFork=1`);
  assert.equal(trustAfter.json?.canForkWorktree, true, '回滚后主仓信任与可用状态须保持不变');
  assert.ok(fs.existsSync(keepSess.file), '主仓既有其他会话不得受影响');
});

test('R373-A08 [清单#8] 同名分支拒绝静默复用：未检出返 WORKTREE_BRANCH_EXISTS、已检出返 WORKTREE_BRANCH_IN_USE', async () => {
  const ws = srv.createWorkspace('a08-branch', { initGit: true, withCommit: true, trusted: true });
  const oldSha = gitHeadSha(ws.cwd);
  runGit(ws.cwd, ['branch', 'gui/dup-free', oldSha]);

  const holderDir = path.join(srv.wsRoot, 'a08-holder');
  runGit(ws.cwd, ['worktree', 'add', '-q', '-b', 'gui/dup-inuse', holderDir]);
  fs.writeFileSync(path.join(holderDir, 'holder.txt'), 'keep-holder');

  // 推进主仓 HEAD，以验证拒绝复用且不检出旧提交
  fs.writeFileSync(path.join(ws.cwd, 'main-next.txt'), 'next');
  runGit(ws.cwd, ['add', 'main-next.txt']);
  runGit(ws.cwd, ['commit', '-q', '-m', 'advance']);

  const src = srv.seedSession(ws, { title: 'A08 分支冲突', turns: threeRoundTurns() });

  const rExists = await srv.api('POST', '/api/fork', {
    sessionId: src.sid,
    projectHash: ws.hash,
    mode: 'worktree',
    worktree: { name: 'dup-free' },
  });
  assertErrorEnvelope(rExists, 409, 'WORKTREE_BRANCH_EXISTS', srv.home, '同名未检出分支');
  assert.equal(fs.existsSync(path.join(`${ws.cwd}-worktrees`, 'dup-free')), false, '拒绝复用不得创建工作树目录');
  assert.equal(runGit(ws.cwd, ['rev-parse', 'gui/dup-free']).stdout.trim(), oldSha, '原本地分支指向不得变化');

  const rInUse = await srv.api('POST', '/api/fork', {
    sessionId: src.sid,
    projectHash: ws.hash,
    mode: 'worktree',
    worktree: { name: 'dup-inuse' },
  });
  assertErrorEnvelope(rInUse, 409, 'WORKTREE_BRANCH_IN_USE', srv.home, '同名已检出分支');
  assert.equal(fs.readFileSync(path.join(holderDir, 'holder.txt'), 'utf8'), 'keep-holder', '已有检出工作树不得受影响');
});

test('R373-A09 [清单#9] 无提交空仓拦截：forFork=1 返 no_head、mode=worktree 返 400 NO_GIT_HEAD', async () => {
  const emptyRepo = srv.createWorkspace('a09-empty', { initGit: true, withCommit: false, trusted: true });
  const src = srv.seedSession(emptyRepo, { title: 'A09 空仓会话', turns: threeRoundTurns() });

  const probe = await srv.api('GET', `/api/worktree/session-summary?cwd=${q(emptyRepo.cwd)}&forFork=1`);
  assert.equal(probe.status, 200);
  assert.equal(probe.json?.canForkWorktree, false);
  assert.equal(probe.json?.forkWorktreeDisabledReason, 'no_head');
  assert.equal(probe.json?.hasHead, false);
  assert.equal(probe.json?.dirtyFileCount, null);

  const fk = await srv.api('POST', '/api/fork', { sessionId: src.sid, projectHash: emptyRepo.hash, mode: 'worktree' });
  assertErrorEnvelope(fk, 400, 'NO_GIT_HEAD', srv.home, '无提交空仓');
  assert.equal(fs.existsSync(`${emptyRepo.cwd}-worktrees`), false, '失败后不得创建工作树容器');
});

test('R373-A10 [清单#9] 已移除残留工作树拦截：本体与子目录 forFork=1 返 prunable、分叉返 409 WORKTREE_PRUNABLE', async () => {
  const mainRepo = srv.createWorkspace('a10-main', { initGit: true, withCommit: true, trusted: true });
  const wtDir = path.join(`${mainRepo.cwd}-worktrees`, 'a10-gone');
  runGit(mainRepo.cwd, ['worktree', 'add', '-q', '-b', 'gui/a10-gone', wtDir]);
  const wtProj = srv.registerExistingDir(wtDir, { trusted: true });
  const src = srv.seedSession(wtProj, { title: 'A10 残树会话', turns: threeRoundTurns() });

  // 外部直接移除工作树目录（不 prune）
  fs.rmSync(wtDir, { recursive: true, force: true });

  for (const probePath of [wtDir, path.join(wtDir, 'nested', 'sub')]) {
    const probe = await srv.api('GET', `/api/worktree/session-summary?cwd=${q(probePath)}&forFork=1`);
    assert.equal(probe.status, 200, `prunable 探测(${probePath})应返 200: ${probe.text}`);
    assert.equal(probe.json?.canForkWorktree, false);
    assert.equal(probe.json?.forkWorktreeDisabledReason, 'prunable');
  }

  const fk = await srv.api('POST', '/api/fork', { sessionId: src.sid, projectHash: wtProj.hash, mode: 'worktree' });
  assertErrorEnvelope(fk, 409, 'WORKTREE_PRUNABLE', srv.home, '已移除工作树');
});

test('R373-A11 [清单#10] 非 Git 目录降级 NOT_GIT_REPO 与未知/无效源 cwd 错误契约', async () => {
  // 1) 普通非 Git 目录
  const plain = srv.createWorkspace('a11-plain', { initGit: false, trusted: true });
  const plainSess = srv.seedSession(plain, { title: 'A11 非 Git 会话', turns: threeRoundTurns() });
  const probe = await srv.api('GET', `/api/worktree/session-summary?cwd=${q(plain.cwd)}&forFork=1`);
  assert.equal(probe.status, 200);
  assert.equal(probe.json?.canForkWorktree, false);
  assert.equal(probe.json?.forkWorktreeDisabledReason, 'not_git');
  assert.equal(probe.json?.hasHead, null);
  assert.equal(probe.json?.dirtyFileCount, null);

  const fkPlain = await srv.api('POST', '/api/fork', { sessionId: plainSess.sid, projectHash: plain.hash, mode: 'worktree' });
  assertErrorEnvelope(fkPlain, 400, 'NOT_GIT_REPO', srv.home, '非 Git 目录');

  // 2) 无法定位源工作目录（无 .cgui-meta.json 且 JSONL 缺失 cwd）
  const orphanHash = 'r373-orphan-cwd-unknown';
  const orphanDir = path.join(srv.home, '.claude', 'projects', orphanHash);
  fs.mkdirSync(orphanDir, { recursive: true });
  const orphanProj = { cwd: plain.cwd, hash: orphanHash, pDir: orphanDir };
  const orphanSess = srv.seedSession(orphanProj, { title: 'A11 缺 cwd 会话', turns: threeRoundTurns(), omitCwd: true });
  const fkUnknown = await srv.api('POST', '/api/fork', { sessionId: orphanSess.sid, projectHash: orphanHash, mode: 'worktree' });
  assertErrorEnvelope(fkUnknown, 400, 'WORKTREE_SOURCE_CWD_UNKNOWN', srv.home, '未知源工作目录');

  // 3) 源工作目录不存在 → 400 INVALID_CWD
  const missingDir = path.join(srv.wsRoot, 'a11-does-not-exist');
  const missingProj = srv.registerExistingDir(missingDir, { trusted: true, writeMeta: true });
  const missingSess = srv.seedSession(missingProj, { title: 'A11 不存在目录会话', turns: threeRoundTurns() });
  const fkMissing = await srv.api('POST', '/api/fork', { sessionId: missingSess.sid, projectHash: missingProj.hash, mode: 'worktree' });
  assertErrorEnvelope(fkMissing, 400, 'INVALID_CWD', srv.home, '无效/不存在源目录');
});

test('R373-A12 [清单#11] 未信任仓库零命令派生与完整 trust 元数据（信任一次后即刻解锁）', async () => {
  const gitSrv = await startIsolatedServer({ tag: 'api-untrusted', wrapGit: true });
  try {
    const repo = gitSrv.createWorkspace('a12-untrusted', { initGit: true, withCommit: true, trusted: false });
    const src = gitSrv.seedSession(repo, { title: 'A12 未信任仓库', turns: threeRoundTurns() });

    gitSrv.clearGitCalls();
    const probe = await gitSrv.api('GET', `/api/worktree/session-summary?cwd=${q(repo.cwd)}&forFork=1`);
    assert.equal(probe.status, 200, `未信任探测应返 200: ${probe.text}`);
    assert.equal(probe.json?.canForkWorktree, false);
    assert.equal(probe.json?.forkWorktreeDisabledReason, 'untrusted');
    assert.equal(probe.json?.hasHead, null);
    assert.equal(probe.json?.dirtyFileCount, null);
    assert.equal(typeof probe.json?.canTrustInPlace, 'boolean', '未信任响应须含 canTrustInPlace 布尔值');
    assert.ok(typeof probe.json?.untrustedTarget === 'string' && probe.json.untrustedTarget.length > 0, '未信任响应须含 untrustedTarget');

    const fkBlocked = await gitSrv.api('POST', '/api/fork', { sessionId: src.sid, projectHash: repo.hash, mode: 'worktree' });
    assertErrorEnvelope(fkBlocked, 403, 'WORKSPACE_NOT_TRUSTED', gitSrv.home, '未信任仓库分叉');
    const trust = fkBlocked.json?.trust;
    assert.ok(trust && typeof trust === 'object', '403 WORKSPACE_NOT_TRUSTED 须附 trust 元数据');
    for (const k of ['directory', 'root', 'isHome', 'rootIsHome', 'nativeRequired', 'canTrustInPlace']) {
      assert.ok(k in trust, `trust 元数据缺失字段 ${k}`);
    }
    assert.deepEqual(gitSrv.readGitCalls(), [], '未信任仓库探测与分叉请求均严禁派生任何 git 子进程');

    // 通过公开 /api/workspace-trust 信任一次后解锁
    const gTrust = await gitSrv.api('GET', `/api/workspace-trust?cwd=${q(repo.cwd)}`);
    assert.equal(gTrust.status, 200);
    const pTrust = await gitSrv.api('POST', '/api/workspace-trust', { cwd: repo.cwd, expectRoot: gTrust.json.root });
    assert.equal(pTrust.status, 200);

    const probeAfter = await gitSrv.api('GET', `/api/worktree/session-summary?cwd=${q(repo.cwd)}&forFork=1`);
    assert.equal(probeAfter.json?.canForkWorktree, true);
    const fkOk = await gitSrv.api('POST', '/api/fork', { sessionId: src.sid, projectHash: repo.hash, mode: 'worktree' });
    assert.equal(fkOk.status, 200, `信任后应成功分叉: ${fkOk.text}`);
  } finally {
    await gitSrv.stop();
  }
});

test('R373-A13 [清单#12] dirtyFileCount 精确计数（未跟踪目录合并为 1）且分叉后源工作区逐字节不变', async () => {
  const ws = srv.createWorkspace('a13-dirty', { initGit: true, withCommit: true, trusted: true });
  fs.writeFileSync(path.join(ws.cwd, 'staged.txt'), 'staged content\n');
  runGit(ws.cwd, ['add', 'staged.txt']);
  fs.writeFileSync(path.join(ws.cwd, 'README.md'), '# modified unstaged\n');
  const untrackedDir = path.join(ws.cwd, 'new-dir');
  fs.mkdirSync(untrackedDir, { recursive: true });
  fs.writeFileSync(path.join(untrackedDir, 'a.txt'), 'untracked-a\n');
  fs.writeFileSync(path.join(untrackedDir, 'b.txt'), 'untracked-b\n');

  const srcStatusBefore = runGit(ws.cwd, ['status', '--porcelain']).stdout;
  const stagedBefore = fs.readFileSync(path.join(ws.cwd, 'staged.txt'));
  const readmeBefore = fs.readFileSync(path.join(ws.cwd, 'README.md'));
  const untrackedABefore = fs.readFileSync(path.join(untrackedDir, 'a.txt'));

  const probe = await srv.api('GET', `/api/worktree/session-summary?cwd=${q(ws.cwd)}&forFork=1`);
  assert.equal(probe.status, 200);
  assert.equal(probe.json?.canForkWorktree, true);
  assert.equal(probe.json?.dirtyFileCount, 3, '1 已暂存 + 1 未暂存 + 1 未跟踪目录（合并计 1）应为 3');

  const src = srv.seedSession(ws, { title: 'A13 脏工作区', turns: threeRoundTurns() });
  const fk = await srv.api('POST', '/api/fork', { sessionId: src.sid, projectHash: ws.hash, mode: 'worktree' });
  assert.equal(fk.status, 200, `脏工作区仍应允许分叉: ${fk.text}`);
  const wtStatus = runGit(fk.json.worktree.path, ['status', '--porcelain']).stdout.trim();
  assert.equal(wtStatus, '', '新工作树工作区必须干净，不带入未提交改动');

  assert.equal(runGit(ws.cwd, ['status', '--porcelain']).stdout, srcStatusBefore, '源目录 git status 必须不变');
  assert.ok(fs.readFileSync(path.join(ws.cwd, 'staged.txt')).equals(stagedBefore));
  assert.ok(fs.readFileSync(path.join(ws.cwd, 'README.md')).equals(readmeBefore));
  assert.ok(fs.readFileSync(path.join(untrackedDir, 'a.txt')).equals(untrackedABefore));
});

test('R373-A14 [清单#13] 同仓并发 2 路自动命名建树串行安全，前序失败不影响后续请求', async () => {
  const ws = srv.createWorkspace('a14-concurrent', { initGit: true, withCommit: true, trusted: true });
  const src = srv.seedSession(ws, { title: 'A14 并发分叉', turns: threeRoundTurns() });

  const [r1, r2] = await Promise.all([
    srv.api('POST', '/api/fork', { sessionId: src.sid, projectHash: ws.hash, mode: 'worktree' }),
    srv.api('POST', '/api/fork', { sessionId: src.sid, projectHash: ws.hash, mode: 'worktree' }),
  ]);
  assert.equal(r1.status, 200, `并发第 1 路应返 200: ${r1.text}`);
  assert.equal(r2.status, 200, `并发第 2 路应返 200: ${r2.text}`);
  assert.notEqual(r1.json.newSessionId, r2.json.newSessionId);
  assert.notEqual(r1.json.worktree.path, r2.json.worktree.path);
  assert.notEqual(r1.json.worktree.branch, r2.json.worktree.branch);
  assert.equal(fs.existsSync(r1.json.worktree.path) && fs.existsSync(r2.json.worktree.path), true);
  assert.equal(listDirSafe(ws.pDir).some((n) => n.endsWith('.forking')), false);

  // 前序失败后再次建树应正常成功
  const failRes = await srv.api('POST', '/api/fork', {
    sessionId: src.sid,
    projectHash: ws.hash,
    upToUuid: newUuid(),
    mode: 'worktree',
  });
  assert.equal(failRes.status, 404);
  const afterFail = await srv.api('POST', '/api/fork', { sessionId: src.sid, projectHash: ws.hash, mode: 'worktree' });
  assert.equal(afterFail.status, 200, `失败后再次建树应返 200: ${afterFail.text}`);
});

test('R373-A15 [清单#15] 同名目录冲突 409 WORKTREE_ALREADY_EXISTS 与越界 403 FORBIDDEN_WORKSPACE 脱敏拦截', async () => {
  const ws = srv.createWorkspace('a15-conflict', { initGit: true, withCommit: true, trusted: true });
  const src = srv.seedSession(ws, { title: 'A15 目录冲突', turns: threeRoundTurns() });
  const conflictDir = path.join(`${ws.cwd}-worktrees`, 'exist-dir');
  fs.mkdirSync(conflictDir, { recursive: true });
  const sentinel = path.join(conflictDir, 'sentinel.txt');
  fs.writeFileSync(sentinel, 'do-not-touch');

  const rDup = await srv.api('POST', '/api/fork', {
    sessionId: src.sid,
    projectHash: ws.hash,
    mode: 'worktree',
    worktree: { name: 'exist-dir' },
  });
  assertErrorEnvelope(rDup, 409, 'WORKTREE_ALREADY_EXISTS', srv.home, '同名目录冲突');
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'do-not-touch', '不得删除或覆写既有目录内容');

  // 越界目录（根目录）
  const rootDir = process.platform === 'win32' ? 'C:\\' : '/';
  const forbidProj = srv.registerExistingDir(rootDir, { trusted: false, writeMeta: true });
  const forbidSess = srv.seedSession(forbidProj, { title: 'A15 越界目录', turns: threeRoundTurns() });
  const rForbid = await srv.api('POST', '/api/fork', {
    sessionId: forbidSess.sid,
    projectHash: forbidProj.hash,
    mode: 'worktree',
  });
  assertErrorEnvelope(rForbid, 403, 'FORBIDDEN_WORKSPACE', srv.home, '越界目录');
  assertNoSensitiveLeak(rForbid.text, srv.home, '越界响应脱敏');
});

test('R373-A16 [清单#14] 公网受限双链路（standard / readonly-approve / 静态外置隧道）全口径 Fail-Closed + 零仓库探测', async () => {
  const tSrv = await startIsolatedServer({ tag: 'api-tunnel', wrapGit: true, enableFakeCloudflared: true });
  try {
    const repo = tSrv.createWorkspace('a16-repo', { initGit: true, withCommit: true, trusted: true });
    const src = tSrv.seedSession(repo, { title: 'A16 公网受限会话', turns: threeRoundTurns() });
    const pass = 'R373!GatePass#2026';

    // 1) standard 与 readonly-approve 动态托管隧道
    for (const profile of ['standard', 'readonly-approve']) {
      const tun = await tSrv.startTunnelAndLogin(profile, `r373-${profile}`, pass, '203.0.113.73');
      tSrv.clearGitCalls();

      // POST /api/fork 全模式拒绝 -> 403 TUNNEL_SCOPE_RESTRICTED + Cache-Control: no-store
      for (const extra of [{}, { mode: 'in-place' }, { mode: 'worktree' }]) {
        const res = await httpRaw(tSrv.port, {
          method: 'POST',
          path: '/api/fork',
          headers: tun.headers(),
          body: { sessionId: src.sid, projectHash: repo.hash, ...extra },
        });
        assertErrorEnvelope(res, 403, 'TUNNEL_SCOPE_RESTRICTED', tSrv.home, `${profile} POST /api/fork ${JSON.stringify(extra)}`);
        assertNoStoreHeader(res.headers, `${profile} POST /api/fork`);
      }

      // GET /api/worktree/session-summary?forFork=1 及重复参数变体
      for (const qs of [`cwd=${q(repo.cwd)}&forFork=1`, `cwd=${q(repo.cwd)}&forFork=1&forFork=1`]) {
        const sr = await httpRaw(tSrv.port, {
          method: 'GET',
          path: `/api/worktree/session-summary?${qs}`,
          headers: tun.headers(),
        });
        assertNoStoreHeader(sr.headers, `${profile} session-summary ${qs}`);
        if (profile === 'readonly-approve') {
          assertErrorEnvelope(sr, 403, 'TUNNEL_SCOPE_RESTRICTED', tSrv.home, `readonly-approve ${qs}`);
        } else {
          assert.equal(sr.status, 200, `standard ${qs} 应返 200: ${sr.text}`);
          assert.deepEqual(sr.json, {
            ok: true,
            isGitRepo: false,
            isWorktree: false,
            canForkWorktree: false,
            forkWorktreeDisabledReason: 'restricted',
            hasHead: null,
            dirtyFileCount: null,
          });
        }
      }
      assert.deepEqual(tSrv.readGitCalls(), [], `${profile} 受限探测严禁触发 git 子进程`);
    }

    // 2) 静态外置隧道
    await tSrv.api('POST', '/api/tunnel/emergency-stop').catch(() => {});
    const st = await tSrv.enableStaticTunnelAndLogin('static-r373.example.com', 'R373!Static#2026', '203.0.113.173');
    tSrv.clearGitCalls();
    for (const extra of [{}, { mode: 'in-place' }, { mode: 'worktree' }]) {
      const res = await httpRaw(tSrv.port, {
        method: 'POST',
        path: '/api/fork',
        headers: st.headers(),
        body: { sessionId: src.sid, projectHash: repo.hash, ...extra },
      });
      assertErrorEnvelope(res, 403, 'LOCAL_ONLY', tSrv.home, `static POST /api/fork ${JSON.stringify(extra)}`);
      assertNoStoreHeader(res.headers, `static POST /api/fork`);
    }
    for (const qs of [`cwd=${q(repo.cwd)}&forFork=1`, `cwd=${q(repo.cwd)}&forFork=1&forFork=1`]) {
      const sr = await httpRaw(tSrv.port, {
        method: 'GET',
        path: `/api/worktree/session-summary?${qs}`,
        headers: st.headers(),
      });
      assertNoStoreHeader(sr.headers, `static session-summary ${qs}`);
      assert.equal(sr.status, 200, `static ${qs} 应返 200: ${sr.text}`);
      assert.deepEqual(sr.json, {
        ok: true,
        isGitRepo: false,
        isWorktree: false,
        canForkWorktree: false,
        forkWorktreeDisabledReason: 'restricted',
        hasHead: null,
        dirtyFileCount: null,
      });
    }
    assert.deepEqual(tSrv.readGitCalls(), [], '静态外置隧道受限探测严禁触发 git 子进程');
  } finally {
    await tSrv.stop();
  }
});
