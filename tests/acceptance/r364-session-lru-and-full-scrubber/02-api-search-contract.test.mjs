// r364-session-lru-and-full-scrubber API 黑盒验收（二）：跨会话全文检索全契约（A05–A09）
// 依据：.devflow/r364-session-lru-and-full-scrubber-接口.md（§1.2, §2, B20–B24）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  makeSizedPng,
  newUuid,
  setFileMtime,
  startIsolatedServer,
} from './helpers/harness.mjs';

test('A05 [§1.2/B20] 跨会话检索按 mtime 降序、最后生效标题不误报旧名、1+4 配额去重、续聊摘要、带空格斜杠命令与大图行正文', async () => {
  const srv = await startIsolatedServer({ tag: 'api-a05' });
  try {
    const ws1 = srv.createWorkspace('r364-a05-ws1');
    const ws2 = srv.createWorkspace('r364-a05-ws2');
    const now = Date.now();

    // 1) 排序验证：older (now - 120s) vs newer (now - 10s)
    const sOlder = srv.seedSession(ws1, {
      title: 'A05较旧会话',
      turns: [{ q: 'A05_SORT_KEYWORD 较旧记录', a: '收到较旧记录' }],
      mtimeMs: now - 120_000,
    });
    const sNewer = srv.seedSession(ws2, {
      title: 'A05较新会话',
      turns: [{ q: 'A05_SORT_KEYWORD 较新记录', a: '收到较新记录' }],
      mtimeMs: now - 10_000,
    });

    const rSort = await srv.api('GET', '/api/search?q=A05_SORT_KEYWORD');
    assert.equal(rSort.status, 200);
    assert.equal(rSort.json.q, 'A05_SORT_KEYWORD');
    assert.ok(rSort.json.hits.length >= 2);
    const idxNew = rSort.json.hits.findIndex((h) => h.sessionId === sNewer.sid);
    const idxOld = rSort.json.hits.findIndex((h) => h.sessionId === sOlder.sid);
    assert.ok(idxNew >= 0 && idxOld >= 0 && idxNew < idxOld, `较新 mtime 会话必须排在较旧之前，实际顺序: ${JSON.stringify(rSort.json.hits.map((h) => ({ sid: h.sessionId, mtimeMs: h.mtimeMs })))}`);
    for (const h of rSort.json.hits) {
      assert.equal(typeof h.mtimeMs, 'number', '所有命中均须携带数字型 mtimeMs');
      assert.ok(['title', 'prompt', 'content'].includes(h.matchSource), `非法 matchSource: ${h.matchSource}`);
      assert.equal(typeof h.snippet, 'string');
    }

    // 2) projectHash 限定过滤 + limit 截断
    const rScoped = await srv.api('GET', `/api/search?q=A05_SORT_KEYWORD&projectHash=${encodeURIComponent(ws1.hash)}&limit=1`);
    assert.equal(rScoped.status, 200);
    assert.equal(rScoped.json.hits.length, 1);
    assert.equal(rScoped.json.hits[0].projectHash, ws1.hash);

    // 3) 多次改名：仅最后生效标题参与匹配；旧改名与被清空标题不误报；正文满 5+ 条仍优先 1(title)+4(content) 收口
    const quotaToken = 'A05_QUOTA_UNIQ_99';
    const deadTitleToken = 'A05_OLD_DEAD_TITLE_88';
    const clearedTitleToken = 'A05_CLEARED_TITLE_77';
    const sQuota = srv.seedSession(ws1, {
      title: null,
      turns: Array.from({ length: 8 }, (_, i) => ({
        q: `第${i + 1}轮正文包含 ${quotaToken} 计数${i + 1}`,
        a: `回复第${i + 1}轮`,
      })),
      extraTailLines: [
        { type: 'custom-title', customTitle: deadTitleToken, sessionId: undefined },
        { type: 'custom-title', customTitle: `最终标题 ${quotaToken}`, sessionId: undefined },
      ],
      mtimeMs: now - 5_000,
    });
    // 修正 extraTailLines 中 sessionId
    const sQuotaRaw = fs.readFileSync(sQuota.file, 'utf8').replace(/"customTitle"/g, `"sessionId":"${sQuota.sid}","customTitle"`);
    fs.writeFileSync(sQuota.file, sQuotaRaw);
    setFileMtime(sQuota.file, now - 5_000);

    const sCleared = srv.seedSession(ws1, {
      title: null,
      turns: [{ q: '普通提问', a: '普通回复' }],
      mtimeMs: now - 6_000,
    });
    fs.appendFileSync(
      sCleared.file,
      `${JSON.stringify({ type: 'custom-title', customTitle: clearedTitleToken, sessionId: sCleared.sid })}\n`
      + `${JSON.stringify({ type: 'custom-title', customTitle: '', sessionId: sCleared.sid })}\n`,
    );

    const rDead = await srv.api('GET', `/api/search?q=${deadTitleToken}`);
    assert.equal(rDead.status, 200);
    assert.equal(rDead.json.hits.length, 0, `已被覆盖的旧自定义标题不得误报: ${JSON.stringify(rDead.json.hits)}`);

    const rCleared = await srv.api('GET', `/api/search?q=${clearedTitleToken}`);
    assert.equal(rCleared.status, 200);
    assert.equal(rCleared.json.hits.length, 0, `已被清空的旧自定义标题不得误报: ${JSON.stringify(rCleared.json.hits)}`);

    const rQuota = await srv.api('GET', `/api/search?q=${quotaToken}`);
    assert.equal(rQuota.status, 200);
    const quotaHits = rQuota.json.hits.filter((h) => h.sessionId === sQuota.sid);
    assert.equal(quotaHits.length, 5, `单会话配额上限须严格为 5 条，实际=${quotaHits.length}`);
    const titleHits = quotaHits.filter((h) => h.matchSource === 'title');
    const contentHits = quotaHits.filter((h) => h.matchSource === 'content');
    assert.equal(titleHits.length, 1, '正文已满 5 条时最后生效标题仍须优先占 1 额不漏报');
    assert.equal(contentHits.length, 4, '标题占 1 额后正文按 4 条收口（1+4）');
    assert.equal(titleHits[0].role, 'title', 'title 命中的 role 须固定为 "title"');
    assert.ok(typeof titleHits[0].timestamp === 'string' && !Number.isNaN(Date.parse(titleHits[0].timestamp)), 'title 命中须带有效 ISO 时间戳');

    // 4) 续聊摘要命中（matchSource="prompt", role="user"）+ 正文已覆首问不重复出 prompt
    const summaryToken = 'A05_SUMMARY_PROMPT_ONLY';
    const summaryTs = '2026-12-29T06:30:00.000Z';
    const sSum = srv.seedSession(ws1, {
      title: 'A05续聊摘要测试',
      turns: [{ q: '首问只含普通词不重复', a: '普通回复' }],
      extraTailLines: [{ type: 'summary', summary: `续聊摘要记录：${summaryToken}`, timestamp: summaryTs }],
      mtimeMs: now - 4_000,
    });
    const rSum = await srv.api('GET', `/api/search?q=${summaryToken}`);
    assert.equal(rSum.status, 200);
    const sumHits = rSum.json.hits.filter((h) => h.sessionId === sSum.sid);
    assert.equal(sumHits.length, 1, `续聊摘要应精确命中 1 条，实际=${JSON.stringify(sumHits)}`);
    assert.equal(sumHits[0].matchSource, 'prompt');
    assert.equal(sumHits[0].role, 'user');
    assert.equal(sumHits[0].timestamp, summaryTs);

    // 首问正文命中去重：正文已命中首问，不应再额外产出一条 prompt 命中
    const firstPromptToken = 'A05_FIRST_PROMPT_DEDUP';
    const sDedup = srv.seedSession(ws1, {
      title: 'A05首问去重',
      turns: [{ q: `首条提问内容 ${firstPromptToken}`, a: '回复不含关键词' }],
      mtimeMs: now - 3_000,
    });
    const rDedup = await srv.api('GET', `/api/search?q=${firstPromptToken}`);
    assert.equal(rDedup.status, 200);
    const dedupHits = rDedup.json.hits.filter((h) => h.sessionId === sDedup.sid);
    assert.equal(dedupHits.length, 1, `正文已覆首问时不得重复产出摘要命中，实际=${JSON.stringify(dedupHits)}`);

    // 5) 带空格斜杠命令（冷/热两次查询均一致命中）+ 大量噪声元数据行 + 超大合法 PNG 图片行内有效文本
    const bigPngB64 = makeSizedPng(320, 320, { noisy: true }).toString('base64');
    assert.ok(bigPngB64.length > 350_000, '确保测试图 base64 足够大以覆盖超长行解析');
    const noiseLines = Array.from({ length: 120 }, (_, i) => ({
      type: 'progress',
      uuid: `prog-a05-${i}`,
      timestamp: new Date(now - 20_000 + i * 10).toISOString(),
      data: { note: '/deploy staging-a05 noise metadata' },
    }));
    const sSlashAndImg = srv.seedSession(ws2, {
      title: 'A05斜杠命令与大图行会话',
      turns: [
        { q: '/deploy staging-a05 --canary', a: '已按带空格斜杠命令发布' },
        {
          userContent: [
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: bigPngB64 } },
            { type: 'text', text: '大图附带的正文口令 A05_BIGIMG_TEXT_FOUND' },
          ],
          a: '大图分析完成',
        },
      ],
      extraTailLines: noiseLines,
      mtimeMs: now - 2_000,
    });

    const rSlashCold = await srv.api('GET', `/api/search?q=${encodeURIComponent('/deploy staging-a05')}`);
    const rSlashHot = await srv.api('GET', `/api/search?q=${encodeURIComponent('/deploy staging-a05')}`);
    assert.equal(rSlashCold.status, 200);
    assert.equal(rSlashHot.status, 200);
    assert.ok(rSlashCold.json.hits.some((h) => h.sessionId === sSlashAndImg.sid), '冷启动须命中带空格斜杠命令');
    assert.ok(rSlashHot.json.hits.some((h) => h.sessionId === sSlashAndImg.sid), '热状态须一致命中带空格斜杠命令');
    assert.deepEqual(
      rSlashCold.json.hits.map((h) => `${h.sessionId}:${h.matchSource}`),
      rSlashHot.json.hits.map((h) => `${h.sessionId}:${h.matchSource}`),
      '带空格斜杠命令冷热状态检索结果须一致',
    );

    const rBigImg = await srv.api('GET', '/api/search?q=A05_BIGIMG_TEXT_FOUND');
    assert.equal(rBigImg.status, 200);
    assert.ok(rBigImg.json.hits.some((h) => h.sessionId === sSlashAndImg.sid), '含超大图片的对话条目中有效文本正文须准确命中');
  } finally {
    await srv.stop();
  }
});

test('A06 [§1.2/B21] 跨会话检索字面量安全匹配：连字符开头、正则元字符与双引号/反斜杠精确命中且不误匹配正则', async () => {
  const srv = await startIsolatedServer({ tag: 'api-a06' });
  try {
    const ws = srv.createWorkspace('r364-a06-ws');
    const sLit = srv.seedSession(ws, {
      title: 'A06字面量 -e --version 标题',
      turns: [
        { q: '命令行参数 -e --version --glob=*.txt 原样记录', a: '已记录连字符参数' },
        { q: '正则元字符字面量 foo.*bar[0-9]+(baz)?$ 精确检测', a: '已记录元字符' },
        { q: '带反斜杠与双引号 path\\to\\"quoted_r364"\\end 检验', a: '已记录引号反斜杠' },
      ],
    });
    // 对照会话：仅在正则模式下才匹配 foo.*bar[0-9]+(baz)?$，字面量模式下绝不可命中
    const sDecoy = srv.seedSession(ws, {
      title: 'A06正则误配对照',
      turns: [{ q: 'fooXYZbar999baz 不含正则字面量符号', a: '对照回复' }],
    });

    for (const [label, q] of [
      ['连字符开头', '-e --version'],
      ['正则元字符', 'foo.*bar[0-9]+(baz)?$'],
      ['双引号与反斜杠', '\\"quoted_r364"\\'],
    ]) {
      const r = await srv.api('GET', `/api/search?q=${encodeURIComponent(q)}`);
      assert.equal(r.status, 200, `${label} 查询应返 200，实际=${r.status} ${r.text.slice(0, 200)}`);
      assert.ok(r.json.hits.some((h) => h.sessionId === sLit.sid), `${label} 须精确命中字面量会话`);
      assert.equal(r.json.hits.some((h) => h.sessionId === sDecoy.sid), false, `${label} 不得按正则误匹配对照会话`);
    }
  } finally {
    await srv.stop();
  }
});

test('A07 [§1.2/§2/B23] 隐藏工作区即时生效、指定隐藏工作区返空、缺省字段放行，配置损坏/非法/不可读返脱敏 500 SEARCH_PREFS_UNAVAILABLE 及目录不可读返 500 SEARCH_FAILED', async () => {
  const srv = await startIsolatedServer({ tag: 'api-a07' });
  try {
    const wsVisible = srv.createWorkspace('r364-a07-vis');
    const wsHide = srv.createWorkspace('r364-a07-hide');
    const token = 'A07_HIDE_GUARD_TOKEN';
    srv.seedSession(wsVisible, { title: 'A07可见会话', turns: [{ q: `${token} 可见内容`, a: 'ok' }] });
    srv.seedSession(wsHide, { title: 'A07将隐藏会话', turns: [{ q: `${token} 隐藏内容`, a: 'ok' }] });

    // 1) prefs 仅含其他键而缺省 hiddenProjects → 正常 200 返回两工作区命中
    fs.writeFileSync(srv.prefsFile, `${JSON.stringify({ releaseNotesSeen: '9.9.9', customFlag: true })}\n`);
    const rInit = await srv.api('GET', `/api/search?q=${token}`);
    assert.equal(rInit.status, 200);
    assert.ok(rInit.json.hits.some((h) => h.projectHash === wsHide.hash), '未隐藏前须命中 wsHide');
    assert.ok(rInit.json.hits.some((h) => h.projectHash === wsVisible.hash), '须命中 wsVisible');

    // 2) 通过公开 API 隐藏 wsHide 后立刻生效，且显式指定已隐藏/不存在 projectHash 返回空数组
    const putHide = await srv.api('PUT', '/api/prefs/hidden-projects', { hidden: [wsHide.hash] });
    assert.equal(putHide.status, 200);

    const rAfterHide = await srv.api('GET', `/api/search?q=${token}`);
    assert.equal(rAfterHide.status, 200);
    assert.equal(rAfterHide.json.hits.some((h) => h.projectHash === wsHide.hash), false, '隐藏工作区后立刻搜索不得再出现该工作区');
    assert.ok(rAfterHide.json.hits.some((h) => h.projectHash === wsVisible.hash), '未隐藏工作区仍须命中');
    assert.equal(rAfterHide.text.includes(srv.home), false, '正常响应不得泄露本机 HOME 绝对路径');

    const rExplicitHidden = await srv.api('GET', `/api/search?q=${token}&projectHash=${encodeURIComponent(wsHide.hash)}`);
    assert.equal(rExplicitHidden.status, 200);
    assert.deepEqual(rExplicitHidden.json.hits, [], '显式指定已隐藏工作区须返回空结果 200');

    const rNonExistWs = await srv.api('GET', `/api/search?q=${token}&projectHash=-nonexistent-workspace-r364`);
    assert.equal(rNonExistWs.status, 200);
    assert.deepEqual(rNonExistWs.json.hits, [], '指定不存在工作区须返回空结果 200');

    // 3) 过滤配置文件损坏 / 顶层非纯对象 / hiddenProjects 非纯字符串数组 / 不可读 → 全部拒放并返回脱敏 500 SEARCH_PREFS_UNAVAILABLE
    const badPrefsCases = [
      ['损坏 JSON', '{"hiddenProjects": ['],
      ['顶层 null', 'null'],
      ['顶层数组', '[]'],
      ['hiddenProjects 非数组', '{"hiddenProjects": "abc"}'],
      ['hiddenProjects 含非字符串元素', '{"hiddenProjects": ["ok", 123]}'],
    ];
    for (const [label, content] of badPrefsCases) {
      fs.writeFileSync(srv.prefsFile, content);
      const r500 = await srv.api('GET', `/api/search?q=${token}`);
      assert.equal(r500.status, 500, `[${label}] 期望 500，实际=${r500.status} ${r500.text.slice(0, 200)}`);
      assert.equal(r500.json?.ok, false);
      assert.equal(r500.json?.code, 'SEARCH_PREFS_UNAVAILABLE', `[${label}] 错误码须为 SEARCH_PREFS_UNAVAILABLE，实际=${r500.json?.code}`);
      assert.equal(r500.text.includes(srv.home), false, `[${label}] 错误响应严禁泄露 HOME 绝对路径`);
      assert.equal(r500.text.includes(srv.runDir), false, `[${label}] 错误响应严禁泄露运行目录绝对路径`);
    }

    // 不可读权限（非 root 且 POSIX 时生效）
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      fs.writeFileSync(srv.prefsFile, '{"hiddenProjects": []}\n');
      try {
        fs.chmodSync(srv.prefsFile, 0o000);
        const rUnreadable = await srv.api('GET', `/api/search?q=${token}`);
        assert.equal(rUnreadable.status, 500, `prefs 不可读须返 500，实际=${rUnreadable.status}`);
        assert.equal(rUnreadable.json?.code, 'SEARCH_PREFS_UNAVAILABLE');
        assert.equal(rUnreadable.text.includes(srv.home), false, '不可读错误响应严禁泄露绝对路径');
      } finally {
        fs.chmodSync(srv.prefsFile, 0o600);
      }

      // 4) 工作区根目录权限拒绝 → 脱敏 500 SEARCH_FAILED
      fs.writeFileSync(srv.prefsFile, '{"hiddenProjects": []}\n');
      try {
        fs.chmodSync(srv.projectsDir, 0o000);
        const rSysFail = await srv.api('GET', `/api/search?q=${token}`);
        assert.equal(rSysFail.status, 500, `工作区根目录无权限须返 500，实际=${rSysFail.status} ${rSysFail.text.slice(0, 200)}`);
        assert.equal(rSysFail.json?.ok, false);
        assert.equal(rSysFail.json?.code, 'SEARCH_FAILED', `错误码须为 SEARCH_FAILED，实际=${rSysFail.json?.code}`);
        assert.equal(rSysFail.text.includes(srv.home), false, 'SEARCH_FAILED 严禁泄露 HOME 绝对路径');
        assert.equal(rSysFail.text.includes(srv.projectsDir), false, 'SEARCH_FAILED 严禁泄露 projects 目录路径');
      } finally {
        fs.chmodSync(srv.projectsDir, 0o700);
      }
    }
  } finally {
    await srv.stop();
  }
});

test('A08 [§1.2/B24] 全新环境（无会话目录）、缺省/短关键词返空 200 + 最小精简运行环境（无外部 rg）一致性检索', async () => {
  // Part A: 全新环境，.claude/projects 尚未创建
  const srvFresh = await startIsolatedServer({ tag: 'api-a08-fresh', skipCreateProjectsDir: true });
  try {
    assert.equal(fs.existsSync(srvFresh.projectsDir), false, '前置：全新环境 projects 目录尚未创建');
    for (const [label, url, expectQ] of [
      ['缺省 q', '/api/search', ''],
      ['单字符 q', '/api/search?q=x', 'x'],
      ['带空白单字符 q', '/api/search?q=%20x%20', 'x'],
      ['正常词但无目录', '/api/search?q=hello_fresh_env', 'hello_fresh_env'],
    ]) {
      const r = await srvFresh.api('GET', url);
      assert.equal(r.status, 200, `[全新环境/${label}] 期望 200，实际=${r.status} ${r.text.slice(0, 200)}`);
      assert.equal(r.json?.q, expectQ, `[全新环境/${label}] q 期望 ${JSON.stringify(expectQ)}，实际=${JSON.stringify(r.json?.q)}`);
      assert.deepEqual(r.json?.hits, [], `[全新环境/${label}] hits 须为空数组`);
      assert.equal(r.json?.truncated, false);
    }
  } finally {
    await srvFresh.stop();
  }

  // Part B: 最小精简运行环境（PATH 中仅含 node，不含 rg/grep）
  const srvMin = await startIsolatedServer({ tag: 'api-a08-min', minimalPathNoRg: true });
  try {
    const ws = srvMin.createWorkspace('r364-a08-min-ws');
    const now = Date.now();
    const token = 'A08_MINENV_SHARED';
    const sOld = srvMin.seedSession(ws, {
      title: 'A08旧会话',
      turns: [{ q: `${token} 旧正文`, a: '旧回复' }],
      extraTailLines: [{ type: 'summary', summary: `续聊摘要 ${token}_SUM`, timestamp: '2026-12-28T05:00:00.000Z' }],
      mtimeMs: now - 90_000,
    });
    const sNew = srvMin.seedSession(ws, {
      title: null,
      turns: [{ q: `${token} 新正文`, a: '新回复' }],
      mtimeMs: now - 5_000,
    });
    fs.appendFileSync(
      sNew.file,
      `${JSON.stringify({ type: 'custom-title', customTitle: 'A08_MIN_DEAD_TITLE', sessionId: sNew.sid })}\n`
      + `${JSON.stringify({ type: 'custom-title', customTitle: `最新标题 ${token}`, sessionId: sNew.sid })}\n`,
    );
    setFileMtime(sNew.file, now - 5_000);

    const rMain = await srvMin.api('GET', `/api/search?q=${token}`);
    assert.equal(rMain.status, 200, `最小精简环境检索应返 200: ${rMain.text.slice(0, 200)}`);
    const newIdx = rMain.json.hits.findIndex((h) => h.sessionId === sNew.sid);
    const oldIdx = rMain.json.hits.findIndex((h) => h.sessionId === sOld.sid);
    assert.ok(newIdx >= 0 && oldIdx >= 0 && newIdx < oldIdx, '最小精简环境须按会话 mtime 降序返回');
    assert.ok(rMain.json.hits.some((h) => h.sessionId === sNew.sid && h.matchSource === 'title'), '最小精简环境须命中最后生效标题');

    const rDead = await srvMin.api('GET', '/api/search?q=A08_MIN_DEAD_TITLE');
    assert.equal(rDead.status, 200);
    assert.deepEqual(rDead.json.hits, [], '最小精简环境被覆盖旧标题不得误报');

    const rSum = await srvMin.api('GET', `/api/search?q=${token}_SUM`);
    assert.equal(rSum.status, 200);
    assert.ok(rSum.json.hits.some((h) => h.sessionId === sOld.sid && h.matchSource === 'prompt'), '最小精简环境须命中续聊摘要');
  } finally {
    await srvMin.stop();
  }
});

test('A09 [§2/B22] 并发读取同一会话单端断开不中断他端 + 超额跨会话检索有界排队降级与取消出队保护', async () => {
  const srv = await startIsolatedServer({ tag: 'api-a09' });
  try {
    const ws = srv.createWorkspace('r364-a09-ws');

    // 1) 并发读取同一较大历史：客户端 A 立即 abort，客户端 B 仍完整收到 200
    const sHeavy = srv.seedLongSession(ws, {
      title: 'A09并发单端取消会话',
      turnCount: 80,
      prefix: 'CONC',
      padReplyBytes: 40_000,
    });
    const histUrl = `/api/sessions/${sHeavy.sid}/messages?projectHash=${encodeURIComponent(ws.hash)}`;
    const acA = new AbortController();
    const reqA = srv.api('GET', histUrl, undefined, { signal: acA.signal }).catch((e) => ({ aborted: true, err: e }));
    const reqB = srv.api('GET', histUrl, undefined, { timeoutMs: 30_000 });
    setTimeout(() => acA.abort(), 5);
    const [resA, resB] = await Promise.all([reqA, reqB]);
    assert.equal(resB.status, 200, `并发同会话另一客户端断开不得中断本端，实际=${resB.status}`);
    assert.equal(resB.json?.total, 160, '未断开客户端须收到完整历史');
    void resA;

    // 2) 跨会话检索高并发溢出有界队列（上限 16）与取消出队验证
    // 构造 32 个中等会话文件（总计 ~24 MiB）拉大单次扫描窗口，同时发 32 个不同查询
    const needle = 'A09_CONCURRENT_RECOVERY_NEEDLE';
    for (let i = 0; i < 32; i += 1) {
      srv.seedLongSession(ws, {
        title: `A09并发压测_${i}`,
        turnCount: 25,
        prefix: `QBULK${i}`,
        padReplyBytes: 15_000,
      });
    }
    const targetSess = srv.seedSession(ws, {
      title: 'A09压测恢复目标',
      turns: [{ q: `最终恢复验证词 ${needle}`, a: 'ok' }],
    });

    const controllers = [];
    const burst = Array.from({ length: 30 }, (_, i) => {
      const ac = new AbortController();
      controllers.push(ac);
      const q = `A09_NO_HIT_BURST_${i}_${newUuid().slice(0, 6)}`;
      return srv.api('GET', `/api/search?q=${q}`, undefined, { signal: ac.signal, timeoutMs: 20_000 })
        .then((r) => ({ kind: 'res', status: r.status, json: r.json }))
        .catch(() => ({ kind: 'aborted' }));
    });
    // 中途主动取消后半批中的 8 个请求，验证排队中请求出队不导致泄漏或卡死
    setTimeout(() => {
      for (let i = 20; i < 28; i += 1) controllers[i].abort();
    }, 15);

    const results = await Promise.all(burst);
    const responses = results.filter((r) => r.kind === 'res');
    assert.ok(responses.length >= 20, `未取消的并发搜索均须完成响应，实际完成=${responses.length}`);
    for (const r of responses) {
      assert.equal(r.status, 200, `并发搜索（含队列满降级）均须返 200 而非 500，实际=${r.status}`);
      assert.ok(Array.isArray(r.json?.hits), 'hits 须为数组');
      assert.equal(typeof r.json?.truncated, 'boolean', 'truncated 须为布尔值');
    }

    // 并发冲击与批量取消结束后，立即发起正常检索仍须精准快速返回（无槽位泄漏/死锁）
    const rRecover = await srv.api('GET', `/api/search?q=${needle}`);
    assert.equal(rRecover.status, 200);
    assert.ok(rRecover.json.hits.some((h) => h.sessionId === targetSess.sid), '高并发与批量中止后服务须健康恢复并精准命中');
  } finally {
    await srv.stop();
  }
});
