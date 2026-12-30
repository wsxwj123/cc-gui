// r364-session-lru-and-full-scrubber API 黑盒验收（一）：历史消息接口全契约（A01–A04）
// 依据：.devflow/r364-session-lru-and-full-scrubber-接口.md（§1.1, §1.2, §2, B01, B03–B05, B13–B14, B19, B25）
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  httpRaw,
  makeSizedPng,
  newUuid,
  startIsolatedServer,
  tunnelHeaders,
} from './helpers/harness.mjs';

function assertCachePrivateNoCache(headers, label) {
  const cc = String(headers.get ? headers.get('cache-control') : headers['cache-control'] || '').toLowerCase();
  assert.ok(cc.includes('private') && cc.includes('no-cache'), `${label}: Cache-Control 须为 private, no-cache，实际=${cc}`);
}

function getHeader(headers, name) {
  if (typeof headers.get === 'function') return headers.get(name);
  return headers[name.toLowerCase()] ?? null;
}

test('A01 [§1.1/B01/B19] 全回合索引结构、噪声过滤不误杀中间标签、512KiB 摘要剥离与千轮截断、includeTurnIndex=0 严格省略及子代理空索引', async () => {
  const srv = await startIsolatedServer({ tag: 'api-a01' });
  try {
    const ws = srv.createWorkspace('r364-a01-ws');
    const tinyPngB64 = makeSizedPng(12, 12, { rgb: [0x10, 0x80, 0xe0] }).toString('base64');
    const longQ = `A01长提问前缀_${'甲'.repeat(160)}_末尾截断测试`;
    const longA = `A01长回复前缀_${'乙'.repeat(210)}_回复截断测试\n第二段不应拼接进首段摘要`;

    const mixed = srv.seedSession(ws, {
      title: 'A01全回合索引混合测试',
      turns: [
        // 真实回合 0：超长提问 + 超长多段回复
        { uUuid: 'u-a01-t0', q: longQ, a: longA },
        // 噪声 1：isMeta=true（须排除）
        { uUuid: 'u-a01-meta', isMeta: true, q: 'META_NOISE_SHOULD_HIDE', omitAssistant: true },
        // 噪声 2：协议系统标签开头（须排除）
        { uUuid: 'u-a01-sys1', q: '<local-command-caveat>系统注入提示</local-command-caveat>', omitAssistant: true },
        { uUuid: 'u-a01-sys2', q: '<task-notification><task-id>t1</task-id></task-notification>', omitAssistant: true },
        { uUuid: 'u-a01-sys3', q: '<command-name>/clear</command-name>', omitAssistant: true },
        // 噪声 3：打断标记（须排除）
        { uUuid: 'u-a01-int', q: '[Request interrupted by user]', omitAssistant: true },
        // 真实回合 1：纯图片无文字提问（须收录，text 为占位文案）
        {
          uUuid: 'u-a01-t1-img',
          userContent: [
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: tinyPngB64 } },
          ],
          a: 'A01_IMAGE_REPLY_OK',
        },
        // 真实回合 2：正文中间讨论协议标签的人工提问（绝不可误杀！）
        {
          uUuid: 'u-a01-t2-midtag',
          q: '请帮我排查正文中间出现 <task-notification> 和 <command-name> 标签时的解析行为',
          a: 'A01_MIDTAG_REPLY_OK',
        },
        // 真实回合 3：尚无助手回复的真实提问（reply 须为空串）
        { uUuid: 'u-a01-t3-noreply', q: 'A01最后一问无助手回复', omitAssistant: true },
      ],
    });

    // 1) 缺省 includeTurnIndex（默认 "1"）+ limit=2（首屏只取尾页，但 turnIndex 须含全部 4 个真实回合）
    const r1 = await srv.api('GET', `/api/sessions/${mixed.sid}/messages?projectHash=${encodeURIComponent(ws.hash)}&limit=2`);
    assert.equal(r1.status, 200, `历史接口应返 200: ${r1.text.slice(0, 300)}`);
    assertCachePrivateNoCache(r1.headers, 'A01 常规历史');
    const etag1 = getHeader(r1.headers, 'etag');
    assert.match(String(etag1 || ''), /^W\/"[^"]+"$/, `响应头须含弱 ETag，实际=${etag1}`);

    const b1 = r1.json;
    assert.equal(typeof b1.historyVersion, 'string', '须返回 historyVersion 字符串');
    assert.ok(b1.historyVersion.length >= 8, `historyVersion 过短: ${b1.historyVersion}`);
    assert.equal(b1.hasNewer, false, '常规尾页 hasNewer 恒为 false');
    assert.equal(b1.anchorMode, false, '常规尾页 anchorMode 恒为 false');
    assert.equal('anchorFound' in b1, false, '未传 anchorUuid/untilUuid 时须严格省略 anchorFound');
    assert.equal('untilReached' in b1, false, '未传 anchorUuid/untilUuid 时须严格省略 untilReached');

    assert.equal(b1.turnIndexTruncated, false);
    assert.equal(b1.turnIndexTotal, 4, `真实提问回合总数应精确为 4，实际=${b1.turnIndexTotal} (${JSON.stringify(b1.turnIndex)})`);
    assert.ok(Array.isArray(b1.turnIndex) && b1.turnIndex.length === 4, `turnIndex 长度应为 4，实际=${b1.turnIndex?.length}`);

    assert.deepEqual(
      b1.turnIndex.map((t) => ({ turnIndex: t.turnIndex, uuid: t.uuid })),
      [
        { turnIndex: 0, uuid: 'u-a01-t0' },
        { turnIndex: 1, uuid: 'u-a01-t1-img' },
        { turnIndex: 2, uuid: 'u-a01-t2-midtag' },
        { turnIndex: 3, uuid: 'u-a01-t3-noreply' },
      ],
      'turnIndex 须过滤噪声、保留正文中间含标签提问，且 0-based 升序排列',
    );
    for (const item of b1.turnIndex) {
      assert.ok(Number.isInteger(item.msgIndex) && item.msgIndex >= 0, `msgIndex 须为非负整数: ${JSON.stringify(item)}`);
      assert.equal(typeof item.ts, 'string', `ts 须为时间戳字符串: ${JSON.stringify(item)}`);
      assert.equal(typeof item.text, 'string');
      assert.equal(item.text.includes('\n'), false, `text 须为单行: ${item.text}`);
      assert.ok(item.text.length > 0 && item.text.length <= 120, `text 长度须在 1..120，实际=${item.text.length}`);
      assert.equal(typeof item.reply, 'string');
      assert.ok(item.reply.length <= 160, `reply 长度须 <= 160，实际=${item.reply.length}`);
    }
    assert.equal(b1.turnIndex[3].reply, '', '无助手回复的回合 reply 须为空串');
    assert.ok(b1.turnIndex[2].text.includes('<task-notification>'), '正文中间含系统标签的人工提问不得被误杀或清空');

    // 2) includeTurnIndex=0 严格省略三字段
    const r0 = await srv.api('GET', `/api/sessions/${mixed.sid}/messages?projectHash=${encodeURIComponent(ws.hash)}&limit=2&includeTurnIndex=0`);
    assert.equal(r0.status, 200);
    assert.equal('turnIndex' in r0.json, false, 'includeTurnIndex=0 须严格省略 turnIndex');
    assert.equal('turnIndexTotal' in r0.json, false, 'includeTurnIndex=0 须严格省略 turnIndexTotal');
    assert.equal('turnIndexTruncated' in r0.json, false, 'includeTurnIndex=0 须严格省略 turnIndexTruncated');

    // 3) 子代理视图：默认空索引；includeTurnIndex=0 严格省略
    const agentId = `agent-a01-${newUuid().slice(0, 8)}`;
    srv.writeSubagent(ws, mixed.sid, agentId, { finalText: 'A01_SUB_DONE' });
    const rSub1 = await srv.api('GET', `/api/sessions/${agentId}/messages?projectHash=${encodeURIComponent(ws.hash)}`);
    assert.equal(rSub1.status, 200, `子代理视图应返 200: ${rSub1.text.slice(0, 200)}`);
    assert.deepEqual(rSub1.json.turnIndex, [], '子代理视图默认 turnIndex 须为空数组');
    assert.equal(rSub1.json.turnIndexTotal, 0, '子代理视图默认 turnIndexTotal 须为 0');
    assert.equal(rSub1.json.turnIndexTruncated, false, '子代理视图默认 turnIndexTruncated 须为 false');

    const rSub0 = await srv.api('GET', `/api/sessions/${agentId}/messages?projectHash=${encodeURIComponent(ws.hash)}&includeTurnIndex=0`);
    assert.equal(rSub0.status, 200);
    assert.equal('turnIndex' in rSub0.json, false, '子代理视图 includeTurnIndex=0 须严格省略 turnIndex');
    assert.equal('turnIndexTotal' in rSub0.json, false, '子代理视图 includeTurnIndex=0 须严格省略 turnIndexTotal');
    assert.equal('turnIndexTruncated' in rSub0.json, false, '子代理视图 includeTurnIndex=0 须严格省略 turnIndexTruncated');

    // 4) 超 1000 轮截断策略：1050 轮 → 丢弃最早批次、保留最新批次且末项为全局 1049，turnIndexTruncated=true
    const s1050 = srv.seedLongSession(ws, { title: 'A01超千轮截断会话', turnCount: 1050, prefix: 'T1050' });
    const r1050 = await srv.api('GET', `/api/sessions/${s1050.sid}/messages?projectHash=${encodeURIComponent(ws.hash)}&limit=10`);
    assert.equal(r1050.status, 200);
    assert.equal(r1050.json.turnIndexTotal, 1050, 'turnIndexTotal 须反映真实 1050 轮');
    assert.equal(r1050.json.turnIndexTruncated, true, '超 1000 轮须置 turnIndexTruncated=true');
    assert.ok(r1050.json.turnIndex.length <= 1000 && r1050.json.turnIndex.length > 0, `截断后长度须在 1..1000，实际=${r1050.json.turnIndex.length}`);
    assert.equal(r1050.json.turnIndex.at(-1).turnIndex, 1049, '超限时末项须始终为最新轮次 1049（0-based）');
    assert.ok(r1050.json.turnIndex[0].turnIndex >= 50, '应丢弃最早批次、保留最新批次');

    // 5) 超过 512 KiB 但轮数 <= 1000：优先剥离早期回复摘要，未丢弃轮次时 turnIndexTruncated 仍为 false
    const turns900 = Array.from({ length: 900 }, (_, i) => ({
      uUuid: `u-512k-${i}`,
      q: `问${String(i).padStart(3, '0')}_${'题'.repeat(110)}`,
      a: `答${String(i).padStart(3, '0')}_${'复'.repeat(150)}`,
    }));
    const s512k = srv.seedSession(ws, { title: 'A01摘要剥离512KiB会话', turns: turns900 });
    const r512k = await srv.api('GET', `/api/sessions/${s512k.sid}/messages?projectHash=${encodeURIComponent(ws.hash)}&limit=4`);
    assert.equal(r512k.status, 200);
    const ti512 = r512k.json.turnIndex;
    const tiBytes = Buffer.byteLength(JSON.stringify(ti512), 'utf8');
    assert.ok(tiBytes <= 512 * 1024, `turnIndex 总序列化须控制在 512 KiB 以内，实际=${tiBytes}`);
    assert.equal(r512k.json.turnIndexTotal, 900);
    assert.equal(ti512.length, 900, '900 轮剥离早期摘要后可全量保留，不应丢弃轮次');
    assert.equal(r512k.json.turnIndexTruncated, false, '仅剥离早期摘要而未丢弃轮次时 turnIndexTruncated 须仍为 false');
    assert.equal(ti512[0].reply, '', '触发 512 KiB 预算时最早轮次 reply 须被优先剥离为空串');
    assert.ok(ti512.at(-1).reply.length > 0, '最新轮次须保留回复摘要');
  } finally {
    await srv.stop();
  }
});

test('A02 [§1.1/B03/B04/B05] 条件请求 If-None-Match 零载荷 304、规范化参数共享 ETag、内容/子代理更新失效与先 400/404/409 后 304 前置顺序', async () => {
  const srv = await startIsolatedServer({ tag: 'api-a02' });
  try {
    const ws1 = srv.createWorkspace('r364-a02-ws1');
    const ws2 = srv.createWorkspace('r364-a02-ws2');
    const sess = srv.seedLongSession(ws1, { title: 'A02条件请求验证会话', turnCount: 20, prefix: 'ETAG' });

    const baseUrl = `/api/sessions/${sess.sid}/messages?projectHash=${encodeURIComponent(ws1.hash)}&limit=10`;
    const first = await srv.api('GET', baseUrl);
    assert.equal(first.status, 200);
    assertCachePrivateNoCache(first.headers, 'A02 首次 200');
    const etag = getHeader(first.headers, 'etag');
    assert.match(String(etag || ''), /^W\/"[^"]+"$/, `首次响应须含弱 ETag，实际=${etag}`);
    const strongForm = String(etag).replace(/^W\//, '');

    // 1) 原样弱 ETag / 强形式 / 多标签列表 / 星号均返回 304 + 空体 + ETag + Cache-Control
    for (const [label, inm] of [
      ['原样弱标签', etag],
      ['强形式弱比较', strongForm],
      ['逗号多标签列表', `W/"unrelated-tag", ${etag}, "another"`],
      ['通配符 *', '*'],
    ]) {
      const r304 = await srv.api('GET', baseUrl, undefined, { headers: { 'If-None-Match': inm } });
      assert.equal(r304.status, 304, `${label} 应返 304，实际=${r304.status}`);
      assert.equal(r304.body.length, 0, `${label} 304 响应体必须为空`);
      assert.equal(getHeader(r304.headers, 'etag'), etag, `${label} 304 须带相同 ETag`);
      assertCachePrivateNoCache(r304.headers, `A02 304 ${label}`);
    }

    // 2) 等价整数参数（前导零 limit=010）共享同一 ETag；不同参数（limit=12 或 includeTurnIndex=0）必须 200 且 ETag 不同
    const rLeadZero = await srv.api(
      'GET',
      `/api/sessions/${sess.sid}/messages?projectHash=${encodeURIComponent(ws1.hash)}&limit=010`,
      undefined,
      { headers: { 'If-None-Match': etag } },
    );
    assert.equal(rLeadZero.status, 304, '等价整数参数 limit=010 须与 limit=10 共享 ETag 并返 304');

    const rDiffLimit = await srv.api(
      'GET',
      `/api/sessions/${sess.sid}/messages?projectHash=${encodeURIComponent(ws1.hash)}&limit=12`,
      undefined,
      { headers: { 'If-None-Match': etag } },
    );
    assert.equal(rDiffLimit.status, 200, '不同 limit=12 不得误命中 304');
    assert.notEqual(getHeader(rDiffLimit.headers, 'etag'), etag, '不同查询参数 ETag 须不同');

    const rDiffTurnIdx = await srv.api(
      'GET',
      `/api/sessions/${sess.sid}/messages?projectHash=${encodeURIComponent(ws1.hash)}&limit=10&includeTurnIndex=0`,
      undefined,
      { headers: { 'If-None-Match': etag } },
    );
    assert.equal(rDiffTurnIdx.status, 200, '不同 includeTurnIndex=0 不得误命中 304');
    assert.notEqual(getHeader(rDiffTurnIdx.headers, 'etag'), etag);

    // 3) 主会话追加新消息后旧 ETag 失效返 200
    srv.appendTurnToSession(sess, { q: 'A02新增主消息', a: 'A02新增主回复' });
    const afterMain = await srv.api('GET', baseUrl, undefined, { headers: { 'If-None-Match': etag } });
    assert.equal(afterMain.status, 200, '主会话新增内容后旧 ETag 必须失效返 200');
    const etag2 = getHeader(afterMain.headers, 'etag');
    assert.notEqual(etag2, etag);
    assert.notEqual(afterMain.json.historyVersion, first.json.historyVersion);

    // 4) 仅新增子代理记录（用量变动）同样使 ETag 失效返 200
    const agentId = `agent-a02-${newUuid().slice(0, 8)}`;
    srv.writeSubagent(ws1, sess.sid, agentId, { finalText: 'A02_SUB_USAGE', usage: { input_tokens: 777, output_tokens: 222 } });
    const afterSub = await srv.api('GET', baseUrl, undefined, { headers: { 'If-None-Match': etag2 } });
    assert.equal(afterSub.status, 200, '子代理记录变化后旧 ETag 必须失效返 200');
    assert.notEqual(getHeader(afterSub.headers, 'etag'), etag2);

    // 5) 前置顺序：带 If-None-Match: * 时仍必须先完成 400 / 404 / 409 校验，绝不提前短路 304
    const bad400 = await srv.api(
      'GET',
      `/api/sessions/${sess.sid}/messages?projectHash=${encodeURIComponent(ws1.hash)}&limit=10abc`,
      undefined,
      { headers: { 'If-None-Match': '*' } },
    );
    assert.equal(bad400.status, 400, '非法参数带 If-None-Match:* 须先返 400');
    assert.equal(bad400.json?.code, 'HISTORY_INVALID_INPUT');

    const miss404 = await srv.api(
      'GET',
      `/api/sessions/${newUuid()}/messages?projectHash=${encodeURIComponent(ws1.hash)}&limit=10`,
      undefined,
      { headers: { 'If-None-Match': '*' } },
    );
    assert.equal(miss404.status, 404, '不存在会话带 If-None-Match:* 须先返 404');
    assert.equal(miss404.json?.code, 'SESSION_NOT_FOUND');

    const wrong409 = await srv.api(
      'GET',
      `/api/sessions/${agentId}/messages?projectHash=${encodeURIComponent(ws2.hash)}`,
      undefined,
      { headers: { 'If-None-Match': '*' } },
    );
    assert.equal(wrong409.status, 409, '子代理跨工作区带 If-None-Match:* 须先返 409');
    assert.equal(wrong409.json?.code, 'AGENT_OWNER_UNRESOLVED');
  } finally {
    await srv.stop();
  }
});

test('A03 [§1.1/B13/B14] untilUuid 连续补齐与 2000 条/16MiB 双重上限、anchorUuid 一步直达与 50MiB 单轮兜底及条件字段精确省略', async () => {
  const srv = await startIsolatedServer({ tag: 'api-a03' });
  try {
    const ws = srv.createWorkspace('r364-a03-ws');

    // 1) 中等会话（200 轮 = 400 条）：测试 untilUuid 正常到达、目标不早于 before、目标不存在
    const sMed = srv.seedLongSession(ws, { title: 'A03中等会话', turnCount: 200, prefix: 'MED' });
    const tail = await srv.api('GET', `/api/sessions/${sMed.sid}/messages?projectHash=${encodeURIComponent(ws.hash)}&limit=40`);
    assert.equal(tail.status, 200);
    assert.equal(tail.json.beforeCursor, 360);

    // 1a) untilUuid 命中早期第 50 轮（下标 98 < before=360，连续扩展在 2000 条与 16 MiB 内）
    const target50 = sMed.uUuids[49];
    const rUntilOk = await srv.api(
      'GET',
      `/api/sessions/${sMed.sid}/messages?projectHash=${encodeURIComponent(ws.hash)}&limit=40&before=360&untilUuid=${target50}`,
    );
    assert.equal(rUntilOk.status, 200);
    assert.equal(rUntilOk.json.anchorFound, true);
    assert.equal(rUntilOk.json.untilReached, true);
    assert.equal(rUntilOk.json.anchorMode, false);
    assert.equal(rUntilOk.json.hasNewer, false);
    assert.ok(rUntilOk.json.messages.some((m) => m.uuid === target50), 'untilUuid 成功覆盖后返回消息须包含目标 UUID');

    // 1b) untilUuid 目标不早于 before（如第 195 轮，已在更晚页）
    const target195 = sMed.uUuids[194];
    const rUntilAfter = await srv.api(
      'GET',
      `/api/sessions/${sMed.sid}/messages?projectHash=${encodeURIComponent(ws.hash)}&limit=40&before=360&untilUuid=${target195}`,
    );
    assert.equal(rUntilAfter.status, 200);
    assert.equal(rUntilAfter.json.anchorFound, true);
    assert.equal(rUntilAfter.json.untilReached, true);

    // 1c) untilUuid 目标不存在 → 回退常规切片，anchorFound=false, untilReached=false
    const rUntilMiss = await srv.api(
      'GET',
      `/api/sessions/${sMed.sid}/messages?projectHash=${encodeURIComponent(ws.hash)}&limit=40&before=360&untilUuid=u-does-not-exist-999`,
    );
    assert.equal(rUntilMiss.status, 200);
    assert.equal(rUntilMiss.json.anchorFound, false);
    assert.equal(rUntilMiss.json.untilReached, false);
    assert.equal(rUntilMiss.json.messages.length, 40, '目标不存在时须回退常规 40 条切片');

    // 2) 超 2000 条条数上限：1100 轮 × 2 条组装消息/轮 = 2200 条，测 untilUuid 触顶与 anchorUuid 一步直达
    const s2200 = srv.seedLongSession(ws, { title: 'A03超2000条会话', turnCount: 1100, prefix: 'BIG2200' });
    const tailBig = await srv.api('GET', `/api/sessions/${s2200.sid}/messages?projectHash=${encodeURIComponent(ws.hash)}&limit=40`);
    assert.equal(tailBig.status, 200);
    assert.ok(tailBig.json.total > 2000, `前置：超大会话组装后消息总数须超过 2000 条，实际=${tailBig.json.total}`);
    assert.ok(tailBig.json.beforeCursor > 2000, `前置：尾页游标须距第 1 轮超过 2000 条，实际=${tailBig.json.beforeCursor}`);
    const rUntilCapCount = await srv.api(
      'GET',
      `/api/sessions/${s2200.sid}/messages?projectHash=${encodeURIComponent(ws.hash)}&limit=40&before=${tailBig.json.beforeCursor}&untilUuid=${s2200.uUuids[0]}`,
    );
    assert.equal(rUntilCapCount.status, 200);
    assert.equal(rUntilCapCount.json.anchorFound, true, '目标存在但超 2000 条上限时 anchorFound 仍须为 true');
    assert.equal(rUntilCapCount.json.untilReached, false, '受 2000 条条数上限保护未覆盖到目标时 untilReached 须为 false');
    assert.ok(rUntilCapCount.json.messages.length <= 2000, `单次返回不得超过 2000 条，实际=${rUntilCapCount.json.messages.length}`);

    // 2b) anchorUuid 一步直达早期第 5 轮（不传 limit 默认 120）
    const rAnchorEarly = await srv.api(
      'GET',
      `/api/sessions/${s2200.sid}/messages?projectHash=${encodeURIComponent(ws.hash)}&anchorUuid=${s2200.uUuids[4]}`,
    );
    assert.equal(rAnchorEarly.status, 200);
    assert.equal(rAnchorEarly.json.anchorFound, true);
    assert.equal(rAnchorEarly.json.anchorMode, true);
    assert.equal(rAnchorEarly.json.hasNewer, true);
    assert.equal('untilReached' in rAnchorEarly.json, false, '传 anchorUuid 时须严格省略 untilReached');
    assert.ok(rAnchorEarly.json.messages.some((m) => m.uuid === s2200.uUuids[4]), '锚点窗口须包含目标回合');
    assert.ok(rAnchorEarly.json.messages.length <= 160 && rAnchorEarly.json.messages.length >= 4, '默认 limit=120 应切出合理上下文窗口');

    // 2c) anchorUuid 命中接近尾端（窗口覆盖至最末条）→ 自然回归常规态
    const rAnchorTail = await srv.api(
      'GET',
      `/api/sessions/${s2200.sid}/messages?projectHash=${encodeURIComponent(ws.hash)}&anchorUuid=${s2200.uUuids[1098]}`,
    );
    assert.equal(rAnchorTail.status, 200);
    assert.equal(rAnchorTail.json.anchorFound, true);
    assert.equal(rAnchorTail.json.anchorMode, false, '覆盖至最末条时须自然回归常规态 anchorMode=false');
    assert.equal(rAnchorTail.json.hasNewer, false, '覆盖至最末条时 hasNewer=false');
    assert.equal('untilReached' in rAnchorTail.json, false);

    // 2d) anchorUuid 目标不存在 → 回退常规尾页
    const rAnchorMiss = await srv.api(
      'GET',
      `/api/sessions/${s2200.sid}/messages?projectHash=${encodeURIComponent(ws.hash)}&anchorUuid=u-no-such-anchor`,
    );
    assert.equal(rAnchorMiss.status, 200);
    assert.equal(rAnchorMiss.json.anchorFound, false);
    assert.equal(rAnchorMiss.json.anchorMode, false);
    assert.equal(rAnchorMiss.json.hasNewer, false);
    assert.equal('untilReached' in rAnchorMiss.json, false);

    // 3) 16 MiB 体积上限保护（untilUuid）+ 50 MiB 单轮兜底（anchorUuid）
    // 构造 12 轮会话：第 1 轮放目标 u-heavy-0；中间 10 轮每轮 ~2 MiB（总 > 20 MiB > 16 MiB）；另建单轮 18 MiB 会话测试 50 MiB 放宽兜底
    const sVol = srv.seedLongSession(ws, {
      title: 'A03体积16MiB上限会话',
      turnCount: 12,
      prefix: 'VOL16M',
      padReplyBytes: 2 * 1024 * 1024,
    });
    const rUntilCapBytes = await srv.api(
      'GET',
      `/api/sessions/${sVol.sid}/messages?projectHash=${encodeURIComponent(ws.hash)}&limit=2&before=22&untilUuid=${sVol.uUuids[0]}`,
    );
    assert.equal(rUntilCapBytes.status, 200);
    assert.equal(rUntilCapBytes.json.anchorFound, true);
    assert.equal(rUntilCapBytes.json.untilReached, false, '超过单次 16 MiB 体积上限时 untilReached 须为 false');

    // 单轮超大（18 MiB，位于 16..50 MiB 之间）：anchorUuid 仍完整返回该轮，绝不产出空窗
    const huge18m = 'H'.repeat(18 * 1024 * 1024);
    const sHugeTurn = srv.seedSession(ws, {
      title: 'A03单轮18MiB兜底会话',
      turns: [
        { uUuid: 'u-huge-0', q: '超大单轮提问', a: `HUGE_HEAD_${huge18m}_HUGE_TAIL` },
        { uUuid: 'u-huge-1', q: '后续小提问', a: '后续小回复' },
      ],
    });
    const rHugeAnchor = await srv.api(
      'GET',
      `/api/sessions/${sHugeTurn.sid}/messages?projectHash=${encodeURIComponent(ws.hash)}&anchorUuid=u-huge-0&limit=2`,
      undefined,
      { timeoutMs: 35_000 },
    );
    assert.equal(rHugeAnchor.status, 200, `单轮 18 MiB anchorUuid 应成功放宽返回 200，实际=${rHugeAnchor.status}`);
    assert.equal(rHugeAnchor.json.anchorFound, true);
    assert.ok(rHugeAnchor.json.messages.length >= 1, '单轮超大（<=50 MiB）不得产出空窗');
    assert.ok(rHugeAnchor.json.messages.some((m) => m.uuid === 'u-huge-0'), '须完整包含目标超大单轮');
  } finally {
    await srv.stop();
  }
});

test('A04 [§1.1/§1.2/§2/B25] 历史与搜索全量非法参数 400 零误读 + 远程受限场景 403 no-store 与获授只读远程 200 放行', async () => {
  const srv = await startIsolatedServer({ tag: 'api-a04', enableFakeCloudflared: true });
  try {
    const ws = srv.createWorkspace('r364-a04-ws');
    const sess = srv.seedSession(ws, {
      title: 'A04参数校验会话',
      turns: [{ uUuid: 'u-a04-1', q: 'A04_REMOTE_TOKEN_OK 校验测试', a: 'A04_REPLY_OK' }],
    });

    // 1) 历史接口 400 HISTORY_INVALID_INPUT 全量矩阵
    const invalidHistoryUrls = [
      ['缺 projectHash', `/api/sessions/${sess.sid}/messages`],
      ['非法 projectHash 含 ..', `/api/sessions/${sess.sid}/messages?projectHash=..%2Fetc`],
      ['非法 sessionId 含空格', `/api/sessions/bad%20id/messages?projectHash=${encodeURIComponent(ws.hash)}`],
      ['重复 limit', `/api/sessions/${sess.sid}/messages?projectHash=${encodeURIComponent(ws.hash)}&limit=10&limit=20`],
      ['重复 projectHash', `/api/sessions/${sess.sid}/messages?projectHash=${encodeURIComponent(ws.hash)}&projectHash=other`],
      ['重复 before', `/api/sessions/${sess.sid}/messages?projectHash=${encodeURIComponent(ws.hash)}&limit=10&before=1&before=2`],
      ['重复 includeTurnIndex', `/api/sessions/${sess.sid}/messages?projectHash=${encodeURIComponent(ws.hash)}&includeTurnIndex=1&includeTurnIndex=0`],
      ['limit 含尾随非数字', `/api/sessions/${sess.sid}/messages?projectHash=${encodeURIComponent(ws.hash)}&limit=120abc`],
      ['limit 越界 0', `/api/sessions/${sess.sid}/messages?projectHash=${encodeURIComponent(ws.hash)}&limit=0`],
      ['limit 越界 2001', `/api/sessions/${sess.sid}/messages?projectHash=${encodeURIComponent(ws.hash)}&limit=2001`],
      ['before 含尾随非数字', `/api/sessions/${sess.sid}/messages?projectHash=${encodeURIComponent(ws.hash)}&limit=10&before=5px`],
      ['before 负数', `/api/sessions/${sess.sid}/messages?projectHash=${encodeURIComponent(ws.hash)}&limit=10&before=-1`],
      ['untilUuid 缺 limit', `/api/sessions/${sess.sid}/messages?projectHash=${encodeURIComponent(ws.hash)}&untilUuid=u-a04-1`],
      ['untilUuid + anchorUuid 互斥', `/api/sessions/${sess.sid}/messages?projectHash=${encodeURIComponent(ws.hash)}&limit=10&untilUuid=u-a04-1&anchorUuid=u-a04-1`],
      ['anchorUuid + before 互斥', `/api/sessions/${sess.sid}/messages?projectHash=${encodeURIComponent(ws.hash)}&limit=10&anchorUuid=u-a04-1&before=5`],
      ['untilUuid 非法字符', `/api/sessions/${sess.sid}/messages?projectHash=${encodeURIComponent(ws.hash)}&limit=10&untilUuid=bad/id`],
      ['anchorUuid 超 128 字符', `/api/sessions/${sess.sid}/messages?projectHash=${encodeURIComponent(ws.hash)}&anchorUuid=${'a'.repeat(129)}`],
      ['includeTurnIndex 非 0/1', `/api/sessions/${sess.sid}/messages?projectHash=${encodeURIComponent(ws.hash)}&includeTurnIndex=true`],
    ];

    for (const [label, url] of invalidHistoryUrls) {
      const r = await srv.api('GET', url);
      assert.equal(r.status, 400, `[历史400/${label}] 期望 400，实际=${r.status} body=${r.text.slice(0, 200)}`);
      assert.equal(r.json?.ok, false, `[历史400/${label}] ok 须为 false`);
      assert.equal(r.json?.code, 'HISTORY_INVALID_INPUT', `[历史400/${label}] code 须为 HISTORY_INVALID_INPUT，实际=${r.json?.code}`);
      assert.equal(typeof r.json?.error, 'string', `[历史400/${label}] 须含 error 文本`);
    }

    // 2) 搜索接口 400 SEARCH_INVALID_QUERY 全量矩阵（含原始 q 超 256 与首尾控制字符先校验再 trim）
    const invalidSearchUrls = [
      ['重复 q', '/api/search?q=alpha&q=beta'],
      ['重复 limit', '/api/search?q=alpha&limit=10&limit=20'],
      ['重复 projectHash', `/api/search?q=alpha&projectHash=${encodeURIComponent(ws.hash)}&projectHash=other`],
      ['原始 q 超 256 字符', `/api/search?q=${'x'.repeat(257)}`],
      ['带首尾空白但原始长 257（先验原始串再 trim）', `/api/search?q=${encodeURIComponent(`  ${'y'.repeat(253)}  `)}`],
      ['首部含 NUL 控制字符 0x00', '/api/search?q=%00abc'],
      ['尾部含 BEL 控制字符 0x07', '/api/search?q=abc%07'],
      ['中间含 VT 控制字符 0x0B', '/api/search?q=ab%0Bc'],
      ['含 US 控制字符 0x1F', '/api/search?q=ab%1Fc'],
      ['含 DEL 控制字符 0x7F', '/api/search?q=ab%7Fc'],
      ['非法 projectHash 含 ..', '/api/search?q=alpha&projectHash=..%2Fsecret'],
      ['limit=0', '/api/search?q=alpha&limit=0'],
      ['limit=101', '/api/search?q=alpha&limit=101'],
      ['limit 含尾随非数字', '/api/search?q=alpha&limit=10abc'],
      ['limit 负数', '/api/search?q=alpha&limit=-1'],
    ];

    for (const [label, url] of invalidSearchUrls) {
      const r = await srv.api('GET', url);
      assert.equal(r.status, 400, `[搜索400/${label}] 期望 400，实际=${r.status} body=${r.text.slice(0, 200)}`);
      assert.equal(r.json?.ok, false, `[搜索400/${label}] ok 须为 false`);
      assert.equal(r.json?.code, 'SEARCH_INVALID_QUERY', `[搜索400/${label}] code 须为 SEARCH_INVALID_QUERY，实际=${r.json?.code}`);
      assert.equal(typeof r.json?.error, 'string', `[搜索400/${label}] 须含 error 文本`);
    }

    // 3) 远程访问与受限 403 契约（先通过 /api/auth-status 核验身份态）
    const tun = await srv.startTunnelAndLogin('standard', 'r364-a04-tun', 'R364!A04#2026', '203.0.113.64');
    const authRes = await httpRaw(srv.port, {
      method: 'GET',
      path: '/api/auth-status',
      headers: tun.headers(),
    });
    assert.equal(authRes.status, 200, `/api/auth-status 应返 200: ${authRes.text}`);

    // 已认证远程只读允许正常调用两接口（200）
    const remHist = await httpRaw(srv.port, {
      method: 'GET',
      path: `/api/sessions/${sess.sid}/messages?projectHash=${encodeURIComponent(ws.hash)}&limit=10`,
      headers: tun.headers(),
    });
    assert.equal(remHist.status, 200, `已认证远程访问历史应返 200，实际=${remHist.status} ${remHist.text.slice(0, 200)}`);

    const remSearch = await httpRaw(srv.port, {
      method: 'GET',
      path: '/api/search?q=A04_REMOTE_TOKEN_OK',
      headers: tun.headers(),
    });
    assert.equal(remSearch.status, 200, `已认证远程访问搜索应返 200，实际=${remSearch.status} ${remSearch.text.slice(0, 200)}`);
    assert.ok(remSearch.json?.hits?.some((h) => h.sessionId === sess.sid), '远程只读搜索应命中会话');

    // 携带相对路径穿越段的远程请求 → 403 (TUNNEL_SCOPE_RESTRICTED / LOCAL_ONLY) + Cache-Control: no-store
    for (const badPath of [
      `/api/sessions/../sessions/${sess.sid}/messages?projectHash=${encodeURIComponent(ws.hash)}`,
      '/api/sessions/../search?q=A04_REMOTE_TOKEN_OK',
    ]) {
      const r403 = await httpRaw(srv.port, {
        method: 'GET',
        path: badPath,
        headers: tun.headers(),
      });
      assert.equal(r403.status, 403, `远程路径穿越 ${badPath} 须返 403，实际=${r403.status} ${r403.text.slice(0, 200)}`);
      assert.ok(
        ['TUNNEL_SCOPE_RESTRICTED', 'LOCAL_ONLY'].includes(r403.json?.code),
        `403 code 须为 TUNNEL_SCOPE_RESTRICTED 或 LOCAL_ONLY，实际=${r403.json?.code}`,
      );
      const cc = String(r403.headers['cache-control'] || '').toLowerCase();
      assert.ok(cc.includes('no-store'), `403 响应须含 Cache-Control: no-store，实际=${cc}`);
    }

    // 未登录匿名远程请求（无 Cookie）被拒绝（401 或 403），绝不返回会话数据
    const anonSearch = await httpRaw(srv.port, {
      method: 'GET',
      path: '/api/search?q=A04_REMOTE_TOKEN_OK',
      headers: tunnelHeaders(tun.hostname, { cfIp: tun.cfIp, cookie: null }),
    });
    assert.ok([401, 403].includes(anonSearch.status), `未认证远程请求必须被拒（401/403），实际=${anonSearch.status}`);
    assert.equal(anonSearch.text.includes('A04_REMOTE_TOKEN_OK'), false, '未认证远程响应绝不得泄露会话内容');

    await srv.api('POST', '/api/tunnel/stop').catch(() => {});
  } finally {
    await srv.stop();
  }
});
