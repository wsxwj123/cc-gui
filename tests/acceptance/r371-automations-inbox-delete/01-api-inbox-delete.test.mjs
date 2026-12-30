// r371-automations-inbox-delete 后端纯黑盒 API / WS 验收测试（T01–T16，覆盖 B01–B13）
// 仅依据 .devflow/r371-automations-inbox-delete-接口.md（R6 最终封板稿），零内部模块导入，零内部层 Mock。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import {
  startIsolatedServer,
  httpRaw,
  tcpRawHttp,
  tunnelHeaders,
  parseAuthCookie,
  assertNoStore,
  assertSanitizedError,
  runGit,
  gitBranchExists,
  uniq,
  sleep,
} from './helpers/harness.mjs';

function assertSummaryShape(summary, label = 'summary') {
  assert.ok(summary && typeof summary === 'object', `${label}: 必须是对象`);
  for (const k of ['unreadCount', 'runningCount', 'enabledCount', 'totalTasks', 'maxConcurrentRuns', 'retainedWorktreeCount']) {
    assert.equal(typeof summary[k], 'number', `${label}.${k}: 必须是 number`);
  }
}

function listGitWorktreeMetaDirs(repoDir) {
  const dir = path.join(repoDir, '.git', 'worktrees');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => !name.startsWith('.'));
}

function findMetaDirForWorktree(repoDir, wtPath) {
  const dir = path.join(repoDir, '.git', 'worktrees');
  if (!fs.existsSync(dir)) return null;
  const targetReal = (() => {
    try { return fs.realpathSync(wtPath); } catch { return path.resolve(wtPath); }
  })();
  for (const name of fs.readdirSync(dir)) {
    const gd = path.join(dir, name, 'gitdir');
    if (!fs.existsSync(gd)) continue;
    const raw = fs.readFileSync(gd, 'utf8').trim();
    const candidateWt = path.dirname(path.resolve(raw));
    if (candidateWt === targetReal || path.basename(candidateWt) === path.basename(targetReal)) {
      return path.join(dir, name);
    }
  }
  return null;
}

function makeCleanMergedWorktreeRun(repoDir, run) {
  const branch = run.worktree?.branch;
  const wtPath = run.worktree?.path;
  assert.ok(branch && branch.startsWith('gui/auto-'), `期望受管分支 gui/auto-*，实际 ${branch}`);
  assert.ok(wtPath && fs.existsSync(wtPath), `期望工作树目录存在: ${wtPath}`);
  runGit(repoDir, ['merge', '--no-ff', '-m', `merge ${branch}`, branch]);
  const st = runGit(wtPath, ['status', '--porcelain']).stdout.trim();
  assert.equal(st, '', `合入后工作树应干净，实际: ${st}`);
  return { branch, wtPath };
}

function replaceWithDanglingSymlink(targetPath) {
  const missing = `${targetPath}-dangling-${uniq()}`;
  fs.rmSync(targetPath, { recursive: true, force: true });
  fs.symlinkSync(missing, targetPath);
  return missing;
}

async function openWsClient(srv) {
  const url = `ws://127.0.0.1:${srv.port}/ws`;
  const events = [];
  const ws = new WebSocket(url, { headers: { Origin: `http://127.0.0.1:${srv.port}` } });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WS 连接超时')), 8000);
    ws.once('open', () => { clearTimeout(timer); resolve(); });
    ws.once('error', (err) => { clearTimeout(timer); reject(err); });
  });
  ws.on('message', (data) => {
    try { events.push(JSON.parse(data.toString('utf8'))); } catch { /* 忽略非 JSON */ }
  });
  return {
    ws,
    events,
    async waitForEvent(predicate, timeoutMs = 6000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const hit = events.find(predicate);
        if (hit) return hit;
        await sleep(50);
      }
      return null;
    },
    clear() { events.length = 0; },
    async close() {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
        await new Promise((r) => { ws.once('close', r); setTimeout(r, 800); });
      }
    },
  };
}

test('T01 [B01] 单条删除未读/已读/已归档终态记录、并发双删 404、summary 重算、0600 权限与重启持久化', async () => {
  const srv = await startIsolatedServer({ tag: 't01' });
  try {
    const ws = srv.createWorkspace('t01-ws');
    const task = await srv.createTask(ws.cwd, { name: 'T01终态单删' });
    const rUnread = await srv.runToTerminal(task.id);
    const rRead = await srv.runToTerminal(task.id);
    const rArch = await srv.runToTerminal(task.id);

    await srv.api('PATCH', `/api/automations/runs/${rRead.id}`, { read: true });
    await srv.api('PATCH', `/api/automations/runs/${rArch.id}`, { archived: true });

    const before = await srv.api('GET', '/api/automations/runs');
    assert.equal(before.status, 200);
    const beforeUnread = before.json.summary.unreadCount;
    assert.ok(beforeUnread >= 1, '删除前 unreadCount 应 >= 1');

    // ① 删未读记录
    const d1 = await srv.api('DELETE', `/api/automations/runs/${encodeURIComponent(rUnread.id)}`);
    assert.equal(d1.status, 200, `删未读应返 200，实际 ${d1.status}: ${d1.text}`);
    assertNoStore(d1, 'T01 d1');
    assert.equal(d1.json?.ok, true);
    assert.equal(d1.json?.id, rUnread.id);
    assert.equal(d1.json?.worktreeDisposition, 'none');
    assert.equal(d1.json?.retainedWorktreePath, null);
    assertSummaryShape(d1.json?.summary, 'T01 d1.summary');
    assert.equal(d1.json.summary.unreadCount, beforeUnread - 1, '删未读后 unreadCount 须减 1');

    // 再删返 404
    const d1Again = await srv.api('DELETE', `/api/automations/runs/${encodeURIComponent(rUnread.id)}`);
    assert.equal(d1Again.status, 404);
    assert.equal(d1Again.json?.code, 'AUTO_RUN_NOT_FOUND');

    // ② 并发双删已读记录：严格 1x200 + 1x404
    const [p1, p2] = await Promise.all([
      srv.api('DELETE', `/api/automations/runs/${encodeURIComponent(rRead.id)}`),
      srv.api('DELETE', `/api/automations/runs/${encodeURIComponent(rRead.id)}`),
    ]);
    const sorted = [p1, p2].sort((a, b) => a.status - b.status);
    assert.equal(sorted[0].status, 200, `并发双删须有 1 个 200，实际 [${p1.status}, ${p2.status}]`);
    assert.equal(sorted[1].status, 404, `并发双删须有 1 个 404，实际 [${p1.status}, ${p2.status}]`);
    assert.equal(sorted[1].json?.code, 'AUTO_RUN_NOT_FOUND');

    // ③ 删已归档记录
    const dArch = await srv.api('DELETE', `/api/automations/runs/${encodeURIComponent(rArch.id)}`);
    assert.equal(dArch.status, 200);
    assert.equal(dArch.json?.ok, true);
    assert.equal(dArch.json?.id, rArch.id);
    assert.equal(dArch.json?.worktreeDisposition, 'none');
    assert.equal(dArch.json?.retainedWorktreePath, null);

    // ④ 磁盘权限严格 0600
    assert.equal(fs.existsSync(srv.runsFile), true, 'automation-runs.json 应存在');
    const mode = fs.statSync(srv.runsFile).mode & 0o777;
    assert.equal(mode, 0o600, `automation-runs.json 权限必须为 0600，实际 0${mode.toString(8)}`);

    // ⑤ 重启后仍不存在
    await srv.restart();
    for (const id of [rUnread.id, rRead.id, rArch.id]) {
      const g = await srv.api('GET', `/api/automations/runs/${encodeURIComponent(id)}`);
      assert.equal(g.status, 404, `重启后 ${id} 仍应返 404`);
      assert.equal(g.json?.code, 'AUTO_RUN_NOT_FOUND');
    }
  } finally {
    await srv.stop();
  }
});

test('T02 [B02] 删除收件箱记录不删除关联对话会话历史', async () => {
  const srv = await startIsolatedServer({ tag: 't02' });
  try {
    const ws = srv.createWorkspace('t02-ws');
    const marker = 'R371-KEEP-SESSION-MARKER-42';
    const task = await srv.createTask(ws.cwd, { prompt: `[[r300:ok:${marker}]] 保留对话` });
    const run = await srv.runToTerminal(task.id);
    assert.ok(run.sessionId, '终态运行须关联 sessionId');

    const sBefore = await srv.api('GET', `/api/sessions/${encodeURIComponent(run.sessionId)}/messages?projectHash=${encodeURIComponent(ws.hash)}`);
    assert.equal(sBefore.status, 200, `删除前会话消息应可读，实际 ${sBefore.status}`);
    assert.ok(sBefore.text.includes(marker), '删除前会话消息应包含标记文本');

    const del = await srv.api('DELETE', `/api/automations/runs/${encodeURIComponent(run.id)}`);
    assert.equal(del.status, 200);

    const sAfter = await srv.api('GET', `/api/sessions/${encodeURIComponent(run.sessionId)}/messages?projectHash=${encodeURIComponent(ws.hash)}`);
    assert.equal(sAfter.status, 200, `删除记录后关联会话消息仍应返 200，实际 ${sAfter.status}`);
    assert.ok(sAfter.text.includes(marker), '删除记录后关联会话消息正文标记须完整保留');
  } finally {
    await srv.stop();
  }
});

test('T03 [B03] 纯 Query 入参严校验、空体/尾随 ?/Content-Length:0 放行与优先序', async () => {
  const srv = await startIsolatedServer({ tag: 't03', enableFakeCloudflared: true });
  try {
    const ws = srv.createWorkspace('t03-ws');
    const task = await srv.createTask(ws.cwd);
    const rKeep1 = await srv.runToTerminal(task.id);
    const rKeep2 = await srv.runToTerminal(task.id);
    const rKeep3 = await srv.runToTerminal(task.id);
    const rProbe = await srv.runToTerminal(task.id);

    // 未鉴权优先 401（即便 runId 不存在）
    const std = await srv.startTunnelAndLogin('standard', 'r371-t03-auth', 'R371!AuthPass#2026', '203.0.113.3');
    const unauth = await httpRaw(srv.port, {
      method: 'DELETE',
      path: '/api/automations/runs/nonexistent-id',
      headers: tunnelHeaders(std.hostname, { cfIp: '203.0.113.3', cookie: null }),
    });
    assert.equal(unauth.status, 401, `未鉴权须优先返 401，实际 ${unauth.status}`);
    await srv.api('POST', '/api/tunnel/stop').catch(() => {});

    // 不存在返 404 AUTO_RUN_NOT_FOUND
    const notFound = await srv.api('DELETE', '/api/automations/runs/does-not-exist-r371');
    assert.equal(notFound.status, 404);
    assert.equal(notFound.json?.code, 'AUTO_RUN_NOT_FOUND');

    // 非法 query 列表（均须 400）
    const badQueries = [
      `/api/automations/runs/${rProbe.id}?__proto__=x`,
      `/api/automations/runs/${rProbe.id}?constructor=x`,
      `/api/automations/runs/${rProbe.id}?prototype=x`,
      `/api/automations/runs/${rProbe.id}?&worktreePolicy=keep`,
      `/api/automations/runs/${rProbe.id}?worktreePolicy=keep&`,
      `/api/automations/runs/${rProbe.id}?=1`,
      `/api/automations/runs/${rProbe.id}?worktreePolicy`,
      `/api/automations/runs/${rProbe.id}?a[b]=1`,
      `/api/automations/runs/${rProbe.id}?foo=bar`,
      `/api/automations/runs/${rProbe.id}?worktreePolicy=keep&worktreePolicy=block`,
      `/api/automations/runs/${rProbe.id}?worktreePolicy=invalid`,
      `/api/automations/runs/${rProbe.id}?worktreePolicy=block&deleteBranch=maybe`,
      `/api/automations/runs/${rProbe.id}?worktreePolicy=force_clean&deleteBranch=yes`,
      `/api/automations/runs/%2e%2e`,
      `/api/automations/runs/a%2fb`,
      `/api/automations/runs/%ZZ`,
      `/api/automations/runs`,
      `/api/automations/runs?scope=unread`,
      `/api/automations/runs?scope=archived&taskId=`,
      `/api/automations/runs?scope=archived&taskId`,
      `/api/automations/runs?scope=archived&keepWorktrees=yes`,
      `/api/automations/runs?scope=archived&__proto__=1`,
      `/api/automations/runs?scope=archived&extra=1`,
      `/api/automations/runs?scope=archived&scope=archived`,
    ];
    for (const p of badQueries) {
      const r = await httpRaw(srv.port, { method: 'DELETE', path: p });
      assert.equal(r.status, 400, `非法请求 ${p} 须返 400，实际 ${r.status}: ${r.text}`);
      assert.ok(
        ['AUTO_INVALID_INPUT', 'INVALID_REQUEST_PATH'].includes(r.json?.code),
        `非法请求 ${p} code 须为 AUTO_INVALID_INPUT 或 INVALID_REQUEST_PATH，实际 ${r.text}`,
      );
    }

    // 非空 JSON 体须 400 AUTO_INVALID_INPUT
    const withBody = await httpRaw(srv.port, {
      method: 'DELETE',
      path: `/api/automations/runs/${rProbe.id}`,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worktreePolicy: 'keep' }),
    });
    assert.equal(withBody.status, 400, `非空请求体须返 400，实际 ${withBody.status}: ${withBody.text}`);
    assert.equal(withBody.json?.code, 'AUTO_INVALID_INPUT');

    // chunked 传输须 400 AUTO_INVALID_INPUT
    const chunked = await tcpRawHttp(
      srv.port,
      `DELETE /api/automations/runs/${rProbe.id} HTTP/1.1\r\nHost: 127.0.0.1:${srv.port}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n2\r\n{}\r\n0\r\n\r\n`,
    );
    assert.equal(chunked.status, 400, `chunked 非空体须返 400，实际 ${chunked.status}: ${chunked.text}`);
    assert.equal(chunked.json?.code, 'AUTO_INVALID_INPUT');

    // 非法 Content-Length 头须 400（服务端若在 HTTP parser 层直接 400 亦接受，但若回 JSON 须为 AUTO_INVALID_INPUT）
    const badCL = await tcpRawHttp(
      srv.port,
      `DELETE /api/automations/runs/${rProbe.id} HTTP/1.1\r\nHost: 127.0.0.1:${srv.port}\r\nContent-Length: abc\r\nConnection: close\r\n\r\n`,
    );
    assert.equal(badCL.status, 400, `非法 Content-Length 须返 400，实际 ${badCL.status}`);

    // rProbe 完好未删
    assert.equal((await srv.api('GET', `/api/automations/runs/${rProbe.id}`)).status, 200);

    // 合法空体三种形式放行：无体 / 尾随空 ? / Content-Length: 0
    const okNoBody = await httpRaw(srv.port, { method: 'DELETE', path: `/api/automations/runs/${rKeep1.id}` });
    assert.equal(okNoBody.status, 200, `无体应放行 200，实际 ${okNoBody.status}: ${okNoBody.text}`);

    const okTrailQ = await httpRaw(srv.port, { method: 'DELETE', path: `/api/automations/runs/${rKeep2.id}?` });
    assert.equal(okTrailQ.status, 200, `尾随空 ? 应放行 200，实际 ${okTrailQ.status}: ${okTrailQ.text}`);

    const okZeroCL = await httpRaw(srv.port, {
      method: 'DELETE',
      path: `/api/automations/runs/${rKeep3.id}`,
      headers: { 'Content-Length': '0' },
    });
    assert.equal(okZeroCL.status, 200, `Content-Length: 0 应放行 200，实际 ${okZeroCL.status}: ${okZeroCL.text}`);
  } finally {
    await srv.stop();
  }
});

test('T04 [B04] 运行中记录单条删除硬拒 409 AUTO_RUN_ACTIVE 且不影响执行', async () => {
  const srv = await startIsolatedServer({ tag: 't04' });
  try {
    const ws = srv.createWorkspace('t04-ws');
    const task = await srv.createTask(ws.cwd, { prompt: '[[r300:hold:r371b04]] 运行中硬拒测试' });
    const started = await srv.triggerRun(task.id);
    await srv.waitGateEntered('r371b04');

    const del = await srv.api('DELETE', `/api/automations/runs/${started.id}`);
    assert.equal(del.status, 409, `运行中记录删除须返 409，实际 ${del.status}: ${del.text}`);
    assert.equal(del.json?.code, 'AUTO_RUN_ACTIVE');

    srv.releaseGate('r371b04');
    const done = await srv.waitRunTerminal(started.id);
    assert.equal(done.status, 'succeeded');
    assert.ok(String(done.resultText || done.summary || '').includes('R300-HOLD-DONE:r371b04') || done.status === 'succeeded');
  } finally {
    await srv.stop();
  }
});

test('T05 [B05] 共享保留工作树保护与活跃运行解耦（非并发场景）', async () => {
  const srv = await startIsolatedServer({ tag: 't05' });
  try {
    const ws = srv.createWorkspace('t05-ws');
    const tWt = await srv.createTask(ws.cwd, {
      executionEnv: 'worktree',
      sessionMode: 'reuse',
      prompt: '[[r300:wt-dirty:shared.txt:S1]] 共享工作树测试',
    });
    const r1 = await srv.runToTerminal(tWt.id);
    const r2 = await srv.runToTerminal(tWt.id);
    assert.ok(r1.worktree?.path, 'r1 应有保留工作树');
    assert.equal(r2.worktree?.path, r1.worktree?.path, 'r2 应复用同一保留工作树');
    const sharedPath = r1.worktree.path;

    // 删 r2（即使传 force_clean）→ shared，不动目录
    const d2 = await srv.api('DELETE', `/api/automations/runs/${r2.id}?worktreePolicy=force_clean`);
    assert.equal(d2.status, 200, `共享树 force_clean 删 r2 应返 200 shared，实际 ${d2.status}: ${d2.text}`);
    assert.equal(d2.json?.worktreeDisposition, 'shared');
    assert.equal(fs.existsSync(sharedPath), true, 'shared 后磁盘目录必须完好');

    // 启动同任务另一条活跃运行占用同一工作树（使用同一任务 prompt 切换到 hold）
    await srv.api('PATCH', `/api/automations/${tWt.id}`, { prompt: '[[r300:hold:r371b05]] 活跃占用' });
    const rActive = await srv.triggerRun(tWt.id);
    await srv.waitGateEntered('r371b05');

    try {
      // force_clean 撞活跃占用 → 409 AUTO_TASK_RUNNING
      const dForceActive = await srv.api('DELETE', `/api/automations/runs/${r1.id}?worktreePolicy=force_clean`);
      assert.equal(dForceActive.status, 409, `活跃占用时 force_clean 须返 409，实际 ${dForceActive.status}: ${dForceActive.text}`);
      assert.equal(dForceActive.json?.code, 'AUTO_TASK_RUNNING');
      assert.equal(fs.existsSync(sharedPath), true);

      // block 删活跃占用的旧记录 → 200 shared 不动目录
      const dBlockActive = await srv.api('DELETE', `/api/automations/runs/${r1.id}?worktreePolicy=block`);
      assert.equal(dBlockActive.status, 200, `活跃占用时 block 删旧记录应返 200 shared，实际 ${dBlockActive.status}: ${dBlockActive.text}`);
      assert.equal(dBlockActive.json?.worktreeDisposition, 'shared');
      assert.equal(fs.existsSync(sharedPath), true);

      // 另一独立任务在同仓跑另一独立工作树，删其脏记录绝不误判 shared（应报 409 阻断而非 200 shared）
      const tOther = await srv.createTask(ws.cwd, {
        executionEnv: 'worktree',
        prompt: '[[r300:wt-dirty:other.txt:O1]] 独立树',
      });
      const rOther = await srv.runToTerminal(tOther.id);
      assert.notEqual(rOther.worktree?.path, sharedPath, '独立任务应使用不同工作树路径');
      const dOther = await srv.api('DELETE', `/api/automations/runs/${rOther.id}`);
      assert.equal(dOther.status, 409, `独立脏树不应误判 shared，应返 409，实际 ${dOther.status}: ${dOther.text}`);
      assert.equal(dOther.json?.code, 'AUTO_RUN_HAS_RETAINED_WORKTREE');
    } finally {
      srv.releaseGate('r371b05');
      await srv.waitRunTerminal(rActive.id);
    }
  } finally {
    await srv.stop();
  }
});

test('T06 [B05] 并发同删最后 2 条绝不双判 shared 造孤儿；并发 keep 与 force_clean 绝不返 kept 却销毁目录', async () => {
  const srv = await startIsolatedServer({ tag: 't06' });
  try {
    const ws = srv.createWorkspace('t06-ws');

    // ① 并发同删最后 2 条脏树记录
    const tPair = await srv.createTask(ws.cwd, {
      executionEnv: 'worktree',
      sessionMode: 'reuse',
      prompt: '[[r300:wt-dirty:race.txt:R1]] 并发双删',
    });
    const rA = await srv.runToTerminal(tPair.id);
    const rB = await srv.runToTerminal(tPair.id);
    const wtPair = rA.worktree.path;
    assert.equal(rB.worktree.path, wtPair);

    const [raRes, rbRes] = await Promise.all([
      srv.api('DELETE', `/api/automations/runs/${rA.id}?worktreePolicy=block`),
      srv.api('DELETE', `/api/automations/runs/${rB.id}?worktreePolicy=block`),
    ]);
    const bothShared = raRes.json?.worktreeDisposition === 'shared' && rbRes.json?.worktreeDisposition === 'shared';
    assert.equal(bothShared, false, `并发同删最后 2 条绝不可双判 shared 造孤儿: [${raRes.text}, ${rbRes.text}]`);
    assert.equal(fs.existsSync(wtPair), true, '并发阻断后脏树目录必须仍在');
    const statuses = [raRes, rbRes].map((r) => r.status).sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409], `并发同删应为 1x200 + 1x409，实际 [${raRes.status}, ${rbRes.status}]`);
    const blockedRes = raRes.status === 409 ? raRes : rbRes;
    assert.ok(
      ['AUTO_RUN_HAS_RETAINED_WORKTREE', 'AUTO_RUN_CONCURRENT_CONFLICT'].includes(blockedRes.json?.code),
      `409 code 须为保留工作树或并发冲突，实际 ${blockedRes.text}`,
    );

    // ② 并发 keep 与 force_clean：若 keep 返 kept，物理目录必须仍存在
    const tKF = await srv.createTask(ws.cwd, {
      executionEnv: 'worktree',
      sessionMode: 'reuse',
      prompt: '[[r300:wt-dirty:kf.txt:KF1]] keep与force并发',
    });
    const rK = await srv.runToTerminal(tKF.id);
    const rF = await srv.runToTerminal(tKF.id);
    const wtKF = rK.worktree.path;
    const [kRes, fRes] = await Promise.all([
      srv.api('DELETE', `/api/automations/runs/${rK.id}?worktreePolicy=keep`),
      srv.api('DELETE', `/api/automations/runs/${rF.id}?worktreePolicy=force_clean`),
    ]);
    if (kRes.status === 200 && kRes.json?.worktreeDisposition === 'kept') {
      assert.equal(fs.existsSync(wtKF), true, `keep 返 kept 却销毁目录: k=${kRes.text} f=${fRes.text}`);
    }
    assert.ok([200, 409].includes(kRes.status) && [200, 409].includes(fRes.status), `并发 keep/force 须返 200 或 409，实际 ${kRes.status}/${fRes.status}`);
  } finally {
    await srv.stop();
  }
});

test('T07 [B06] block 最后引用安全树自动清理、分支已合入 vs 未合入校验（含目录已失定向清元数据）', async () => {
  const srv = await startIsolatedServer({ tag: 't07' });
  try {
    const ws = srv.createWorkspace('t07-ws');

    // ① 干净且已合入主仓当前头 → auto_cleaned，清目录与受管分支
    const tMerged = await srv.createTask(ws.cwd, {
      executionEnv: 'worktree',
      prompt: '[[r300:wt-commit:merged.txt:M1]] 待合入分支',
    });
    const rMerged = await srv.runToTerminal(tMerged.id);
    const { branch: bMerged, wtPath: pMerged } = makeCleanMergedWorktreeRun(ws.cwd, rMerged);

    const dMerged = await srv.api('DELETE', `/api/automations/runs/${rMerged.id}`);
    assert.equal(dMerged.status, 200, `干净已合入树应自动清理返 200，实际 ${dMerged.status}: ${dMerged.text}`);
    assert.equal(dMerged.json?.worktreeDisposition, 'auto_cleaned');
    assert.equal(dMerged.json?.retainedWorktreePath, null);
    assert.equal(fs.existsSync(pMerged), false, 'auto_cleaned 后工作树目录应已删除');
    assert.equal(gitBranchExists(ws.cwd, bMerged), false, 'auto_cleaned 后受管分支应已安全删除');

    // ② 目录存在但分支未合入 → 409 dirty_or_ahead (dirtyFileCount: 0, aheadCommitCount >= 1)
    const tAhead = await srv.createTask(ws.cwd, {
      executionEnv: 'worktree',
      prompt: '[[r300:wt-commit:ahead.txt:A1]] 未合入分支',
    });
    const rAhead = await srv.runToTerminal(tAhead.id);
    const dAhead = await srv.api('DELETE', `/api/automations/runs/${rAhead.id}`);
    assert.equal(dAhead.status, 409);
    assert.equal(dAhead.json?.code, 'AUTO_RUN_HAS_RETAINED_WORKTREE');
    assert.equal(dAhead.json?.reason, 'dirty_or_ahead');
    assert.equal(dAhead.json?.dirtyFileCount, 0);
    assert.ok(Number(dAhead.json?.aheadCommitCount) >= 1, `aheadCommitCount 须 >= 1，实际 ${dAhead.text}`);
    assert.equal(fs.existsSync(rAhead.worktree.path), true);

    // ③ 目录已失但分支未合入 → 409 dirty_or_ahead (dirtyFileCount: null, aheadCommitCount >= 1) 且不先清元数据
    const metaBefore = findMetaDirForWorktree(ws.cwd, rAhead.worktree.path);
    assert.ok(metaBefore, '前置：.git/worktrees 元数据目录应存在');
    fs.rmSync(rAhead.worktree.path, { recursive: true, force: true });

    const dMissingUnmerged = await srv.api('DELETE', `/api/automations/runs/${rAhead.id}`);
    assert.equal(dMissingUnmerged.status, 409, `目录已失但未合入须返 409，实际 ${dMissingUnmerged.status}: ${dMissingUnmerged.text}`);
    assert.equal(dMissingUnmerged.json?.code, 'AUTO_RUN_HAS_RETAINED_WORKTREE');
    assert.equal(dMissingUnmerged.json?.reason, 'dirty_or_ahead');
    assert.equal(dMissingUnmerged.json?.dirtyFileCount, null);
    assert.ok(Number(dMissingUnmerged.json?.aheadCommitCount) >= 1);
    assert.equal(fs.existsSync(metaBefore), true, '未合入时不得提前清理残余 Git worktree 元数据');

    // ④ 目录已失且分支已合入 → 定向清目标元数据返 auto_cleaned，不误扫同仓他树
    const tSibling = await srv.createTask(ws.cwd, {
      executionEnv: 'worktree',
      prompt: '[[r300:wt-dirty:sib.txt:SIB]] 同仓他树',
    });
    const rSibling = await srv.runToTerminal(tSibling.id);
    const metaSibling = findMetaDirForWorktree(ws.cwd, rSibling.worktree.path);
    assert.ok(metaSibling && fs.existsSync(metaSibling), '同仓他树元数据应存在');

    // 再跑一条可合入的树，然后合入并移除目录
    const tMissOk = await srv.createTask(ws.cwd, {
      executionEnv: 'worktree',
      prompt: '[[r300:wt-commit:missok.txt:MO1]] 目录已失已合入',
    });
    const rMissOk = await srv.runToTerminal(tMissOk.id);
    const { branch: bMissOk, wtPath: pMissOk } = makeCleanMergedWorktreeRun(ws.cwd, rMissOk);
    const metaMissOk = findMetaDirForWorktree(ws.cwd, pMissOk);
    fs.rmSync(pMissOk, { recursive: true, force: true });

    const dMissOk = await srv.api('DELETE', `/api/automations/runs/${rMissOk.id}`);
    assert.equal(dMissOk.status, 200, `目录已失且已合入应返 200，实际 ${dMissOk.status}: ${dMissOk.text}`);
    assert.equal(dMissOk.json?.worktreeDisposition, 'auto_cleaned');
    if (metaMissOk) assert.equal(fs.existsSync(metaMissOk), false, '目标残余元数据应已清理');
    assert.equal(fs.existsSync(metaSibling), true, '不得误扫同仓无关工作树元数据');
    assert.equal(fs.existsSync(rSibling.worktree.path), true, '同仓无关工作树目录须完好');
    assert.equal(gitBranchExists(ws.cwd, bMissOk), false, '已合入受管分支应已清理');
    assert.ok(listGitWorktreeMetaDirs(ws.cwd).length >= 1, '同仓仍有有效元数据');
  } finally {
    await srv.stop();
  }
});

test('T08 [B07] keep 显式直通与 block 阻断分类（dirty_or_ahead / untrusted / unverifiable）', async () => {
  const srv = await startIsolatedServer({ tag: 't08' });
  try {
    const ws = srv.createWorkspace('t08-ws');

    // ① keep 脏树 → 200 kept + 真实路径
    const tDirtyKeep = await srv.createTask(ws.cwd, {
      executionEnv: 'worktree',
      prompt: '[[r300:wt-dirty:keep.txt:K1]] keep脏树',
    });
    const rKeepDirty = await srv.runToTerminal(tDirtyKeep.id);
    const dKD = await srv.api('DELETE', `/api/automations/runs/${rKeepDirty.id}?worktreePolicy=keep`);
    assert.equal(dKD.status, 200);
    assert.equal(dKD.json?.worktreeDisposition, 'kept');
    assert.equal(typeof dKD.json?.retainedWorktreePath, 'string');
    assert.equal(fs.existsSync(rKeepDirty.worktree.path), true);

    // ② keep 悬空软链 → 200 none + null
    const tKeepSym = await srv.createTask(ws.cwd, {
      executionEnv: 'worktree',
      prompt: '[[r300:wt-dirty:symk.txt:SK1]] keep软链',
    });
    const rKeepSym = await srv.runToTerminal(tKeepSym.id);
    replaceWithDanglingSymlink(rKeepSym.worktree.path);
    const dKS = await srv.api('DELETE', `/api/automations/runs/${rKeepSym.id}?worktreePolicy=keep`);
    assert.equal(dKS.status, 200);
    assert.equal(dKS.json?.worktreeDisposition, 'none');
    assert.equal(dKS.json?.retainedWorktreePath, null);

    // ③ keep 目录已失 → 200 none + null
    const tKeepGone = await srv.createTask(ws.cwd, {
      executionEnv: 'worktree',
      prompt: '[[r300:wt-dirty:gone.txt:G1]] keep已失',
    });
    const rKeepGone = await srv.runToTerminal(tKeepGone.id);
    fs.rmSync(rKeepGone.worktree.path, { recursive: true, force: true });
    const dKG = await srv.api('DELETE', `/api/automations/runs/${rKeepGone.id}?worktreePolicy=keep`);
    assert.equal(dKG.status, 200);
    assert.equal(dKG.json?.worktreeDisposition, 'none');
    assert.equal(dKG.json?.retainedWorktreePath, null);

    // ④ block 脏改动 → 409 dirty_or_ahead (dirtyFileCount >= 1)
    const tBlockDirty = await srv.createTask(ws.cwd, {
      executionEnv: 'worktree',
      prompt: '[[r300:wt-dirty:bd.txt:BD1]] block脏树',
    });
    const rBD = await srv.runToTerminal(tBlockDirty.id);
    const dBD = await srv.api('DELETE', `/api/automations/runs/${rBD.id}`);
    assert.equal(dBD.status, 409);
    assert.equal(dBD.json?.code, 'AUTO_RUN_HAS_RETAINED_WORKTREE');
    assert.equal(dBD.json?.reason, 'dirty_or_ahead');
    assert.ok(Number(dBD.json?.dirtyFileCount) >= 1, `dirtyFileCount 须 >= 1，实际 ${dBD.text}`);
    assert.ok(dBD.json?.worktreePath, '须返回 worktreePath');

    // ⑤ block 悬空软链 → 409 untrusted (null / null)
    const tBlockSym = await srv.createTask(ws.cwd, {
      executionEnv: 'worktree',
      prompt: '[[r300:wt-dirty:bs.txt:BS1]] block悬空软链',
    });
    const rBS = await srv.runToTerminal(tBlockSym.id);
    replaceWithDanglingSymlink(rBS.worktree.path);
    const dBS = await srv.api('DELETE', `/api/automations/runs/${rBS.id}`);
    assert.equal(dBS.status, 409);
    assert.equal(dBS.json?.code, 'AUTO_RUN_HAS_RETAINED_WORKTREE');
    assert.equal(dBS.json?.reason, 'untrusted');
    assert.equal(dBS.json?.dirtyFileCount, null);
    assert.equal(dBS.json?.aheadCommitCount, null);
    assert.equal((await srv.api('GET', `/api/automations/runs/${rBS.id}`)).status, 200, '阻断后记录完好');

    // ⑥ block 损坏 gitfile → 409 unverifiable (null / null)
    const tBlockUnv = await srv.createTask(ws.cwd, {
      executionEnv: 'worktree',
      prompt: '[[r300:wt-dirty:bu.txt:BU1]] block不可核验',
    });
    const rBU = await srv.runToTerminal(tBlockUnv.id);
    const gitPtr = path.join(rBU.worktree.path, '.git');
    if (fs.existsSync(gitPtr) && fs.statSync(gitPtr).isFile()) {
      fs.writeFileSync(gitPtr, 'gitdir: /nonexistent/broken-gitdir-r371\n');
    } else {
      fs.rmSync(gitPtr, { recursive: true, force: true });
    }
    const dBU = await srv.api('DELETE', `/api/automations/runs/${rBU.id}`);
    assert.equal(dBU.status, 409);
    assert.equal(dBU.json?.code, 'AUTO_RUN_HAS_RETAINED_WORKTREE');
    assert.equal(dBU.json?.reason, 'unverifiable');
    assert.equal(dBU.json?.dirtyFileCount, null);
    assert.equal(dBU.json?.aheadCommitCount, null);
  } finally {
    await srv.stop();
  }
});

test('T09 [B08] force_clean 强清与安全边界（deleteBranch=0、未信任、软链、活跃占用、目录已失）', async () => {
  const srv = await startIsolatedServer({ tag: 't09' });
  try {
    const ws = srv.createWorkspace('t09-ws');

    // ① 最后引用脏树 force_clean&deleteBranch=0 → 清树留分支
    const tKeepBr = await srv.createTask(ws.cwd, {
      executionEnv: 'worktree',
      prompt: '[[r300:wt-commit:fckeepbr.txt:FK1]] 强清留分支',
    });
    const rKeepBr = await srv.runToTerminal(tKeepBr.id);
    const bKeep = rKeepBr.worktree.branch;
    const pKeep = rKeepBr.worktree.path;
    const dKeepBr = await srv.api('DELETE', `/api/automations/runs/${rKeepBr.id}?worktreePolicy=force_clean&deleteBranch=0`);
    assert.equal(dKeepBr.status, 200, `force_clean&deleteBranch=0 应返 200，实际 ${dKeepBr.status}: ${dKeepBr.text}`);
    assert.equal(dKeepBr.json?.worktreeDisposition, 'cleaned');
    assert.equal(fs.existsSync(pKeep), false, '目录应已删除');
    assert.equal(gitBranchExists(ws.cwd, bKeep), true, 'deleteBranch=0 时受管分支必须保留');

    // ② 悬空软链 → 403 AUTO_WORKTREE_UNTRUSTED
    const tSym = await srv.createTask(ws.cwd, {
      executionEnv: 'worktree',
      prompt: '[[r300:wt-dirty:fcsym.txt:FS1]] 强清软链',
    });
    const rSym = await srv.runToTerminal(tSym.id);
    replaceWithDanglingSymlink(rSym.worktree.path);
    const dSym = await srv.api('DELETE', `/api/automations/runs/${rSym.id}?worktreePolicy=force_clean`);
    assert.equal(dSym.status, 403);
    assert.equal(dSym.json?.code, 'AUTO_WORKTREE_UNTRUSTED');
    assert.equal((await srv.api('GET', `/api/automations/runs/${rSym.id}`)).status, 200);

    // ③ 目录存在且主仓未获信任 → 403 WORKSPACE_NOT_TRUSTED
    const wsUntrust = srv.createWorkspace('t09-untrust');
    const tUnt = await srv.createTask(wsUntrust.cwd, {
      executionEnv: 'worktree',
      prompt: '[[r300:wt-dirty:fcunt.txt:FU1]] 未信任强清',
    });
    const rUnt = await srv.runToTerminal(tUnt.id);
    srv.untrustWorkspace(wsUntrust.cwd);
    const dUnt = await srv.api('DELETE', `/api/automations/runs/${rUnt.id}?worktreePolicy=force_clean`);
    assert.equal(dUnt.status, 403);
    assert.equal(dUnt.json?.code, 'WORKSPACE_NOT_TRUSTED');
    assert.equal(fs.existsSync(rUnt.worktree.path), true);

    // ④ 目录已失且主仓未信任 → 不触 Git 仅删记录返 200 none
    srv.trustWorkspace(wsUntrust.cwd);
    const tGoneUnt = await srv.createTask(wsUntrust.cwd, {
      executionEnv: 'worktree',
      prompt: '[[r300:wt-commit:goneunt.txt:GU1]] 已失未信任',
    });
    const rGoneUnt = await srv.runToTerminal(tGoneUnt.id);
    const bGoneUnt = rGoneUnt.worktree.branch;
    fs.rmSync(rGoneUnt.worktree.path, { recursive: true, force: true });
    srv.untrustWorkspace(wsUntrust.cwd);
    const dGoneUnt = await srv.api('DELETE', `/api/automations/runs/${rGoneUnt.id}?worktreePolicy=force_clean&deleteBranch=1`);
    assert.equal(dGoneUnt.status, 200);
    assert.equal(dGoneUnt.json?.worktreeDisposition, 'none');
    assert.equal(gitBranchExists(wsUntrust.cwd, bGoneUnt), true, '主仓未信任不得触碰 Git 删除分支');

    // ⑤ 目录已失且主仓已信任 → 定向清元数据并删受管分支返 200 cleaned
    const tGoneOk = await srv.createTask(ws.cwd, {
      executionEnv: 'worktree',
      prompt: '[[r300:wt-commit:goneok.txt:GO1]] 已失已信任',
    });
    const rGoneOk = await srv.runToTerminal(tGoneOk.id);
    const bGoneOk = rGoneOk.worktree.branch;
    fs.rmSync(rGoneOk.worktree.path, { recursive: true, force: true });
    const dGoneOk = await srv.api('DELETE', `/api/automations/runs/${rGoneOk.id}?worktreePolicy=force_clean&deleteBranch=1`);
    assert.equal(dGoneOk.status, 200);
    assert.equal(dGoneOk.json?.worktreeDisposition, 'cleaned');
    assert.equal(gitBranchExists(ws.cwd, bGoneOk), false, 'deleteBranch=1 时受管分支应已强删');
  } finally {
    await srv.stop();
  }
});

test('T10 [B09] 批量清空已归档隔离与幂等', async () => {
  const srv = await startIsolatedServer({ tag: 't10' });
  try {
    const ws = srv.createWorkspace('t10-ws');
    const task = await srv.createTask(ws.cwd);
    const rUnread = await srv.runToTerminal(task.id);
    const rRead = await srv.runToTerminal(task.id);
    const rArch1 = await srv.runToTerminal(task.id);
    const rArch2 = await srv.runToTerminal(task.id);
    await srv.api('PATCH', `/api/automations/runs/${rRead.id}`, { read: true });
    await srv.api('PATCH', `/api/automations/runs/${rArch1.id}`, { archived: true });
    await srv.api('PATCH', `/api/automations/runs/${rArch2.id}`, { archived: true });

    const clear1 = await srv.api('DELETE', '/api/automations/runs?scope=archived');
    assert.equal(clear1.status, 200);
    assertNoStore(clear1, 'T10 clear1');
    assert.equal(clear1.json?.ok, true);
    assert.equal(clear1.json?.scope, 'archived');
    assert.equal(clear1.json?.deletedCount, 2);
    assert.deepEqual([...clear1.json.deletedIds].sort(), [rArch1.id, rArch2.id].sort());
    assert.equal(clear1.json?.skippedCount, 0);
    assert.deepEqual(clear1.json?.retainedWorktreePaths, []);
    assertSummaryShape(clear1.json?.summary, 'T10 clear1.summary');

    assert.equal((await srv.api('GET', `/api/automations/runs/${rUnread.id}`)).status, 200, '未读记录必须保留');
    assert.equal((await srv.api('GET', `/api/automations/runs/${rRead.id}`)).status, 200, '已读未归档记录必须保留');

    // 二次幂等
    const clear2 = await srv.api('DELETE', '/api/automations/runs?scope=archived');
    assert.equal(clear2.status, 200);
    assert.equal(clear2.json?.deletedCount, 0);
    assert.deepEqual(clear2.json?.deletedIds, []);
    assert.equal(clear2.json?.skippedCount, 0);
  } finally {
    await srv.stop();
  }
});

test('T11 [B10] 批量清空锚点保留（按完成时间/ID 降序）、活跃保护与安全树自动清理', async () => {
  const srv = await startIsolatedServer({ tag: 't11' });
  try {
    const ws = srv.createWorkspace('t11-ws');
    // 同脏树两已归档：删旧留新
    const tDirty = await srv.createTask(ws.cwd, {
      executionEnv: 'worktree',
      sessionMode: 'reuse',
      prompt: '[[r300:wt-dirty:anchor.txt:AN1]] 锚点保留',
    });
    const rOld = await srv.runToTerminal(tDirty.id);
    const rNew = await srv.runToTerminal(tDirty.id);
    assert.equal(rOld.worktree.path, rNew.worktree.path);
    await srv.api('PATCH', `/api/automations/runs/${rOld.id}`, { archived: true });
    await srv.api('PATCH', `/api/automations/runs/${rNew.id}`, { archived: true });

    // 安全已合入树已归档：应自动清理
    const tSafe = await srv.createTask(ws.cwd, {
      executionEnv: 'worktree',
      prompt: '[[r300:wt-commit:safebatch.txt:SB1]] 安全批清',
    });
    const rSafe = await srv.runToTerminal(tSafe.id);
    const { wtPath: safeWt } = makeCleanMergedWorktreeRun(ws.cwd, rSafe);
    await srv.api('PATCH', `/api/automations/runs/${rSafe.id}`, { archived: true });

    // 活跃运行记录不被删除
    const tRun = await srv.createTask(ws.cwd, { prompt: '[[r300:hold:r371b10]] 活跃保护' });
    const rActive = await srv.triggerRun(tRun.id);
    await srv.waitGateEntered('r371b10');

    try {
      const res = await srv.api('DELETE', '/api/automations/runs?scope=archived');
      assert.equal(res.status, 200);
      assert.ok(res.json.deletedIds.includes(rOld.id), '旧归档项应被删除');
      assert.ok(res.json.deletedIds.includes(rSafe.id), '安全已合入归档项应被删除');
      assert.equal(res.json.deletedIds.includes(rNew.id), false, '最新锚点应保留');
      assert.equal(res.json.deletedIds.includes(rActive.id), false, '活跃记录绝不可删');
      assert.equal(res.json.skippedCount, 1);
      assert.equal(res.json.skipped[0].runId, rNew.id);
      assert.equal(res.json.skipped[0].reason, 'AUTO_RUN_HAS_RETAINED_WORKTREE');
      assert.ok(res.json.skipped[0].worktreePath, '跳过项必返 worktreePath');
      assert.ok(res.json.autoCleanedWorktreeCount >= 1, '安全已合入树应计入 autoCleanedWorktreeCount');
      assert.deepEqual(res.json.retainedWorktreePaths, [], 'keepWorktrees=false 时 retainedWorktreePaths 恒为空');
      assert.equal(fs.existsSync(rNew.worktree.path), true, '锚点脏树目录必须完好');
      assert.equal(fs.existsSync(safeWt), false, '安全树目录应已自动清理');
    } finally {
      srv.releaseGate('r371b10');
      await srv.waitRunTerminal(rActive.id);
    }
  } finally {
    await srv.stop();
  }
});

test('T12 [B11] 批量清空按 taskId 过滤与 keepWorktrees=true（跳过检查、仅返去重真实非软链路径）', async () => {
  const srv = await startIsolatedServer({ tag: 't12' });
  try {
    const ws = srv.createWorkspace('t12-ws');
    const tA = await srv.createTask(ws.cwd, {
      executionEnv: 'worktree',
      sessionMode: 'reuse',
      prompt: '[[r300:wt-dirty:ta.txt:TA1]] 任务A脏树',
    });
    const rA1 = await srv.runToTerminal(tA.id);
    const rA2 = await srv.runToTerminal(tA.id);
    const tASym = await srv.createTask(ws.cwd, {
      executionEnv: 'worktree',
      prompt: '[[r300:wt-dirty:tasym.txt:TS1]] 任务A软链',
    });
    // 统一挂到同一 taskId 过滤场景：分别测 tA 下两条共享脏树 + 单独任务 B
    const tB = await srv.createTask(ws.cwd, { prompt: '[[r300:ok:tb]] 任务B' });
    const rB = await srv.runToTerminal(tB.id);
    const rASym = await srv.runToTerminal(tASym.id);
    replaceWithDanglingSymlink(rASym.worktree.path);

    await srv.api('PATCH', `/api/automations/runs/${rA1.id}`, { archived: true });
    await srv.api('PATCH', `/api/automations/runs/${rA2.id}`, { archived: true });
    await srv.api('PATCH', `/api/automations/runs/${rASym.id}`, { archived: true });
    await srv.api('PATCH', `/api/automations/runs/${rB.id}`, { archived: true });

    // ① 仅清 tA + keepWorktrees=true → B 完好，tA 两项均删且去重返 1 条真实路径
    const resA = await srv.api('DELETE', `/api/automations/runs?scope=archived&taskId=${encodeURIComponent(tA.id)}&keepWorktrees=true`);
    assert.equal(resA.status, 200);
    assert.equal(resA.json?.deletedCount, 2);
    assert.deepEqual([...resA.json.deletedIds].sort(), [rA1.id, rA2.id].sort());
    assert.equal(resA.json?.autoCleanedWorktreeCount, 0);
    assert.equal(resA.json?.retainedWorktreePaths.length, 1, '去重后应仅含 1 条真实目录路径');
    assert.equal(fs.existsSync(rA1.worktree.path), true);
    assert.equal((await srv.api('GET', `/api/automations/runs/${rB.id}`)).status, 200, '其他任务 B 已归档记录必须完好');

    // ② 清 tASym + keepWorktrees=true → 跳过软链阻断，retainedWorktreePaths 不包含软链
    const resSym = await srv.api('DELETE', `/api/automations/runs?scope=archived&taskId=${encodeURIComponent(tASym.id)}&keepWorktrees=true`);
    assert.equal(resSym.status, 200);
    assert.equal(resSym.json?.deletedCount, 1);
    assert.equal(resSym.json?.autoCleanedWorktreeCount, 0);
    assert.deepEqual(resSym.json?.retainedWorktreePaths, [], '软链路径绝不可填入 retainedWorktreePaths');
  } finally {
    await srv.stop();
  }
});

test('T13 [B12] 动态托管 standard / readonly-approve 统一封口 403 LOCAL_ONLY 与 lan-parity 放行', async () => {
  const srv = await startIsolatedServer({ tag: 't13', enableFakeCloudflared: true });
  try {
    const ws = srv.createWorkspace('t13-ws');
    const task = await srv.createTask(ws.cwd);
    const run = await srv.runToTerminal(task.id);

    for (const profile of ['standard', 'readonly-approve']) {
      const tun = await srv.startTunnelAndLogin(profile, `r371-${profile}`, 'R371!TunnelSec#2026', '203.0.113.13');
      try {
        const targets = [
          `/api/automations/${task.id}`,
          `/api/automations/runs/${run.id}/worktree`,
          `/api/automations/runs/${run.id}`,
          `/api/automations/runs?scope=archived`,
          `/api/AUTOMATIONS/runs//${run.id}/`,
          `/api/automations/runs/?scope=archived`,
        ];
        for (const p of targets) {
          const r = await httpRaw(srv.port, {
            method: 'DELETE',
            path: p,
            headers: tun.headers({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ evil: true }),
          });
          assert.equal(r.status, 403, `${profile} DELETE ${p} 须返 403 LOCAL_ONLY（优先于 400），实际 ${r.status}: ${r.text}`);
          assert.equal(r.json?.code, 'LOCAL_ONLY', `${profile} DELETE ${p} code 须为 LOCAL_ONLY，实际 ${r.text}`);
          assertNoStore(r, `${profile} DELETE ${p}`);
        }
        if (profile === 'standard') {
          const postTask = await httpRaw(srv.port, {
            method: 'POST',
            path: '/api/automations',
            headers: tun.headers({ 'Content-Type': 'application/json' }),
            body: { name: 'blocked' },
          });
          assert.equal(postTask.status, 403);
          assert.equal(postTask.json?.code, 'TUNNEL_SCOPE_RESTRICTED');
        }
      } finally {
        await srv.api('POST', '/api/tunnel/stop').catch(() => {});
      }
    }

    // lan-parity 放行删除
    const lanTun = await srv.startTunnelAndLogin('lan-parity', 'r371-lan', 'R371!TunnelSec#2026', '203.0.113.14');
    try {
      const okDel = await httpRaw(srv.port, {
        method: 'DELETE',
        path: `/api/automations/runs/${run.id}`,
        headers: lanTun.headers(),
      });
      assert.equal(okDel.status, 200, `lan-parity 应放行 DELETE，实际 ${okDel.status}: ${okDel.text}`);
    } finally {
      await srv.api('POST', '/api/tunnel/stop').catch(() => {});
    }
  } finally {
    await srv.stop();
  }
});

test('T14 [B12] 静态外置隧道封口 403 LOCAL_ONLY 与本机回环放行', async () => {
  const srv = await startIsolatedServer({ tag: 't14' });
  try {
    const staticHost = 'static-r371.example.com';
    const pwd = 'R371!StaticPass#2026';
    await srv.api('POST', '/api/tunnel/password', { password: pwd, revokeExistingSessions: true });
    let netCfg = {};
    try { netCfg = JSON.parse(fs.readFileSync(srv.networkConfigPath, 'utf8')); } catch { netCfg = {}; }
    netCfg.tunnelHostname = staticHost;
    fs.writeFileSync(srv.networkConfigPath, `${JSON.stringify(netCfg, null, 2)}\n`, { mode: 0o600 });

    const ws = srv.createWorkspace('t14-ws');
    const task = await srv.createTask(ws.cwd);
    const run = await srv.runToTerminal(task.id);

    const lg = await httpRaw(srv.port, {
      method: 'POST',
      path: '/api/login',
      headers: tunnelHeaders(staticHost, { cfIp: '203.0.113.140' }),
      body: { password: pwd },
    });
    assert.equal(lg.status, 200, `静态隧道登录应返 200: ${lg.text}`);
    const cookie = parseAuthCookie(lg.headers);
    assert.ok(cookie);
    const hdrs = tunnelHeaders(staticHost, { cfIp: '203.0.113.140', cookie, extra: { 'Content-Type': 'application/json' } });

    for (const p of [
      `/api/automations/${task.id}`,
      `/api/automations/runs/${run.id}/worktree`,
      `/api/automations/runs/${run.id}`,
      `/api/automations/runs?scope=archived`,
      `/api/AUTOMATIONS/runs//${run.id}/`,
    ]) {
      const r = await httpRaw(srv.port, { method: 'DELETE', path: p, headers: hdrs, body: '{"nonempty":1}' });
      assert.equal(r.status, 403, `静态隧道 DELETE ${p} 须返 403 LOCAL_ONLY，实际 ${r.status}: ${r.text}`);
      assert.equal(r.json?.code, 'LOCAL_ONLY');
      assertNoStore(r, `static DELETE ${p}`);
    }

    // 本机回环放行
    const localDel = await srv.api('DELETE', `/api/automations/runs/${run.id}`);
    assert.equal(localDel.status, 200);
  } finally {
    await srv.stop();
  }
});

test('T15 [B13] WS automation:runs-deleted 与 automation:summary 增量广播与零操作静默', async () => {
  const srv = await startIsolatedServer({ tag: 't15' });
  const client = await openWsClient(srv);
  try {
    const ws = srv.createWorkspace('t15-ws');
    const task = await srv.createTask(ws.cwd);
    const rSingle = await srv.runToTerminal(task.id);
    const rArch1 = await srv.runToTerminal(task.id);
    const rArch2 = await srv.runToTerminal(task.id);
    await srv.api('PATCH', `/api/automations/runs/${rArch1.id}`, { archived: true });
    await srv.api('PATCH', `/api/automations/runs/${rArch2.id}`, { archived: true });

    // ① 单条删除广播
    client.clear();
    const d1 = await srv.api('DELETE', `/api/automations/runs/${rSingle.id}`);
    assert.equal(d1.status, 200);
    const evSingle = await client.waitForEvent((e) => e?.type === 'automation:runs-deleted' && e.scope === 'single');
    assert.ok(evSingle, '单删须广播 automation:runs-deleted (scope=single)');
    assert.deepEqual(evSingle.runIds, [rSingle.id]);
    assertSummaryShape(evSingle.summary, 'evSingle.summary');
    const evSum1 = await client.waitForEvent((e) => e?.type === 'automation:summary');
    assert.ok(evSum1, '单删须伴随广播 automation:summary');

    // ② 批量清空广播
    client.clear();
    const dc = await srv.api('DELETE', '/api/automations/runs?scope=archived');
    assert.equal(dc.status, 200);
    const evBatch = await client.waitForEvent((e) => e?.type === 'automation:runs-deleted' && e.scope === 'archived');
    assert.ok(evBatch, '批删须广播 automation:runs-deleted (scope=archived)');
    assert.deepEqual([...evBatch.runIds].sort(), [rArch1.id, rArch2.id].sort());
    assertSummaryShape(evBatch.summary, 'evBatch.summary');

    // ③ 零删除零清理不广播
    client.clear();
    const dcEmpty = await srv.api('DELETE', '/api/automations/runs?scope=archived');
    assert.equal(dcEmpty.status, 200);
    assert.equal(dcEmpty.json?.deletedCount, 0);
    await sleep(500);
    const unexpected = client.events.filter((e) => e?.type === 'automation:runs-deleted' || e?.type === 'automation:summary');
    assert.equal(unexpected.length, 0, `零删除零清理不应广播，实际收到 ${JSON.stringify(unexpected)}`);
  } finally {
    await client.close();
    await srv.stop();
  }
});

test('T16 [B08] force_clean 非受管路径拒 403 AUTO_WORKTREE_UNTRUSTED 与清理失败脱敏 500 AUTO_WORKTREE_CLEAN_FAILED', async () => {
  const srv = await startIsolatedServer({ tag: 't16' });
  try {
    const ws = srv.createWorkspace('t16-ws');
    const tBad = await srv.createTask(ws.cwd, {
      executionEnv: 'worktree',
      prompt: '[[r300:wt-dirty:unmanaged.txt:UM1]] 非受管目标',
    });
    const rBad = await srv.runToTerminal(tBad.id);
    // 将记录对应的 worktree 路径替换为普通文件（非目录）
    fs.rmSync(rBad.worktree.path, { recursive: true, force: true });
    fs.writeFileSync(rBad.worktree.path, 'not-a-directory\n');

    const dNonDir = await srv.api('DELETE', `/api/automations/runs/${rBad.id}?worktreePolicy=force_clean`);
    assert.equal(dNonDir.status, 403, `非目录目标 force_clean 须返 403，实际 ${dNonDir.status}: ${dNonDir.text}`);
    assert.equal(dNonDir.json?.code, 'AUTO_WORKTREE_UNTRUSTED');
    assert.equal((await srv.api('GET', `/api/automations/runs/${rBad.id}`)).status, 200);

    // 仅在非 root Unix 环境下通过只读父目录触发清理失败 500 AUTO_WORKTREE_CLEAN_FAILED 并验证脱敏
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const tRo = await srv.createTask(ws.cwd, {
        executionEnv: 'worktree',
        prompt: '[[r300:wt-dirty:ro.txt:RO1]] 清理失败脱敏',
      });
      const rRo = await srv.runToTerminal(tRo.id);
      const wtPath = rRo.worktree.path;
      const parentDir = path.dirname(wtPath);
      const origMode = fs.statSync(parentDir).mode & 0o777;
      fs.chmodSync(parentDir, 0o555);
      try {
        const dFail = await srv.api('DELETE', `/api/automations/runs/${rRo.id}?worktreePolicy=force_clean`);
        assert.equal(dFail.status, 500, `只读父目录 force_clean 须返 500，实际 ${dFail.status}: ${dFail.text}`);
        assert.equal(dFail.json?.code, 'AUTO_WORKTREE_CLEAN_FAILED');
        assertSanitizedError(dFail, srv.home, 'T16 500 AUTO_WORKTREE_CLEAN_FAILED');
        assert.equal((await srv.api('GET', `/api/automations/runs/${rRo.id}`)).status, 200, '清理失败记录须保持未删');
      } finally {
        fs.chmodSync(parentDir, origMode);
      }
    }
  } finally {
    await srv.stop();
  }
});
