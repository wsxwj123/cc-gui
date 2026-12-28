// r331b 黑盒验收（四）：1A 统一评论单 CRUD、双上限、脱敏采集、格式化定界、实时 SSE 与多页隔离（T18–T22）
// 唯一依据：.devflow/r331b-managed-chrome-browser-接口.md（§1.1, §1.3, §6.1–§6.2, §6.4, §8, T15）
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import {
  startIsolatedServer,
  findFreePort,
  releasePort,
  openSse,
  assertNoStoreJson,
  assertCleanDisplayText,
  sleep,
} from './helpers/harness.mjs';
import { createLocalTargetServer } from './helpers/local-target-server.mjs';

const srv = await startIsolatedServer({ tag: 'api04-ann' });
const targetPort = await findFreePort();
const targetSrv = await createLocalTargetServer({ port: targetPort, appPort: srv.port });

after(async () => {
  await srv.stop();
  await targetSrv.close();
  releasePort(targetPort);
});

async function ensureRunningOn(pathname) {
  const st = await srv.api('GET', '/api/managed-browser/status');
  if (st.status === 200 && st.json?.instance?.running) {
    const nav = await srv.api('POST', '/api/managed-browser/navigate', {
      profileId: 'default',
      url: `${targetSrv.baseURL}${pathname}`,
    });
    assert.equal(nav.status, 200, `导航至 ${pathname} 须返 200，实际 ${nav.status}: ${nav.text.slice(0, 140)}`);
    await srv.api('DELETE', '/api/managed-browser/annotations?profileId=default');
    return nav.json.tabId;
  }
  const launch = await srv.api('POST', '/api/managed-browser/launch', {
    profileId: 'default',
    url: `${targetSrv.baseURL}${pathname}`,
  });
  assert.equal(launch.status, 200, `launch ${pathname} 须返 200，实际 ${launch.status}: ${launch.text.slice(0, 140)}`);
  const tabs = await srv.api('GET', '/api/managed-browser/tabs?profileId=default');
  return (tabs.json.tabs.find((t) => t.active) || tabs.json.tabs[0]).tabId;
}

test('T18 [评论单·CRUD、精确 bytes 口径、编号重排、20 条/32 KiB 双上限与 staleUrl 追踪]（§6.4, T15）', async () => {
  // 未运行前置校验 -> 409 MB_BROWSER_NOT_RUNNING
  const pre = await srv.api('GET', '/api/managed-browser/annotations?profileId=default');
  assert.equal(pre.status, 409, `未运行 GET /annotations 须返 409，实际 ${pre.status}: ${pre.text.slice(0, 140)}`);
  assert.equal(pre.json?.code, 'MB_BROWSER_NOT_RUNNING');

  const tabId = await ensureRunningOn('/page-a');

  // 1) 未知 tabId -> 404 MB_TAB_NOT_FOUND
  const badTab = await srv.api('GET', '/api/managed-browser/annotations?profileId=default&tabId=unknown-tab-xyz');
  assert.equal(badTab.status, 404);
  assert.equal(badTab.json?.code, 'MB_TAB_NOT_FOUND');

  // 2) 初始为空且上限为 20 / 32768
  const g0 = await srv.api('GET', `/api/managed-browser/annotations?profileId=default&tabId=${encodeURIComponent(tabId)}`);
  assert.equal(g0.status, 200);
  assertNoStoreJson(g0, 'GET /annotations');
  assert.equal(g0.json?.count, 0);
  assert.equal(g0.json?.bytes, 0);
  assert.equal(g0.json?.maxItems, 20);
  assert.equal(g0.json?.maxBytes, 32768);
  assert.equal(g0.json?.modeActive, false);
  assert.equal(g0.json?.staleUrl, false);
  assert.deepEqual(g0.json?.items, []);

  // 3) 非法入参校验：空 comment / 超 1000 字符 comment / 非法 url
  for (const badBody of [
    { tabId, kind: 'selection', title: 'A', url: `${targetSrv.baseURL}/page-a`, snippet: 'hello', comment: '   ' },
    { tabId, kind: 'selection', title: 'A', url: `${targetSrv.baseURL}/page-a`, snippet: 'hello', comment: 'c'.repeat(1001) },
  ]) {
    const r = await srv.api('POST', '/api/managed-browser/annotations', badBody);
    assert.equal(r.status, 400);
    assert.equal(r.json?.code, 'MB_INVALID_INPUT');
  }
  const badUrl = await srv.api('POST', '/api/managed-browser/annotations', {
    tabId,
    kind: 'selection',
    title: 'A',
    url: 'javascript:alert(1)',
    snippet: 'hello',
    comment: 'valid comment',
  });
  assert.equal(badUrl.status, 400);
  assert.equal(badUrl.json?.code, 'MB_URL_FORBIDDEN');

  // 4) 新增两条评论 -> 201，精确校验 bytes === Buffer.byteLength(JSON.stringify({ items }), 'utf8')
  const p1 = await srv.api('POST', '/api/managed-browser/annotations', {
    profileId: 'default',
    tabId,
    kind: 'selection',
    title: 'R331B Page A',
    url: `${targetSrv.baseURL}/page-a`,
    snippet: '第一段划选正文',
    comment: '请优化这段表述',
  });
  assert.equal(p1.status, 201, `POST /annotations 须返 201，实际 ${p1.status}: ${p1.text}`);
  assert.equal(p1.json?.item?.number, 1);
  assert.equal(p1.json?.count, 1);

  const p2 = await srv.api('POST', '/api/managed-browser/annotations', {
    profileId: 'default',
    tabId,
    kind: 'element',
    title: 'R331B Page A',
    url: `${targetSrv.baseURL}/page-a`,
    snippet: '第二段元素文本',
    selector: '#heading-a',
    elementLabel: 'h1#heading-a',
    comment: '调整字体字号',
  });
  assert.equal(p2.status, 201);
  assert.equal(p2.json?.item?.number, 2);
  assert.equal(p2.json?.count, 2);

  const g2 = await srv.api('GET', `/api/managed-browser/annotations?profileId=default&tabId=${encodeURIComponent(tabId)}`);
  const expectedBytes = Buffer.byteLength(JSON.stringify({ items: g2.json.items }), 'utf8');
  assert.equal(g2.json.bytes, expectedBytes, `bytes 必须严格按 JSON.stringify({ items }) UTF-8 字节数计算（预期 ${expectedBytes}，实测 ${g2.json.bytes}）`);

  // 5) PATCH 修改评论 & 不存在 :id 返 404 MB_ANNOTATION_NOT_FOUND
  const patchOk = await srv.api('PATCH', `/api/managed-browser/annotations/${encodeURIComponent(p2.json.item.id)}`, {
    profileId: 'default',
    tabId,
    comment: '已修订：调整字体为 20px',
  });
  assert.equal(patchOk.status, 200);
  assert.equal(patchOk.json?.item?.comment, '已修订：调整字体为 20px');

  const patch404 = await srv.api('PATCH', '/api/managed-browser/annotations/not-exist-id-404', {
    profileId: 'default',
    tabId,
    comment: 'x',
  });
  assert.equal(patch404.status, 404);
  assert.equal(patch404.json?.code, 'MB_ANNOTATION_NOT_FOUND');

  // 6) DELETE 单条删除第 1 条 -> 剩余第 2 条自动重排为 number: 1
  const del1 = await srv.api('DELETE', `/api/managed-browser/annotations/${encodeURIComponent(p1.json.item.id)}?profileId=default&tabId=${encodeURIComponent(tabId)}`);
  assert.equal(del1.status, 200);
  assert.equal(del1.json?.deletedId, p1.json.item.id);
  assert.equal(del1.json?.count, 1);
  assert.equal(del1.json?.items?.[0]?.id, p2.json.item.id);
  assert.equal(del1.json?.items?.[0]?.number, 1, '删除首条后剩余条目编号必须重排为 1');

  const del404 = await srv.api('DELETE', `/api/managed-browser/annotations/${encodeURIComponent(p1.json.item.id)}?profileId=default&tabId=${encodeURIComponent(tabId)}`);
  assert.equal(del404.status, 404);
  assert.equal(del404.json?.code, 'MB_ANNOTATION_NOT_FOUND');

  // 7) 外部跳页至 Page B -> 保留评论单并标记 staleUrl: true
  await srv.api('POST', '/api/managed-browser/navigate', {
    profileId: 'default',
    tabId,
    url: `${targetSrv.baseURL}/page-b`,
  });
  const gStale = await srv.api('GET', `/api/managed-browser/annotations?profileId=default&tabId=${encodeURIComponent(tabId)}`);
  assert.equal(gStale.status, 200);
  assert.equal(gStale.json?.count, 1, '跳页后应保留既有评论单');
  assert.equal(gStale.json?.staleUrl, true, '跳页后应将 staleUrl 置为 true');

  // 8) 写满 20 条，第 21 条返 400 MB_INVALID_INPUT
  await srv.api('DELETE', `/api/managed-browser/annotations?profileId=default&tabId=${encodeURIComponent(tabId)}`);
  for (let i = 1; i <= 20; i += 1) {
    const r = await srv.api('POST', '/api/managed-browser/annotations', {
      profileId: 'default',
      tabId,
      kind: 'selection',
      title: 'T',
      url: `${targetSrv.baseURL}/page-b`,
      snippet: `s${i}`,
      comment: `c${i}`,
    });
    assert.equal(r.status, 201, `第 ${i} 条写入须返 201，实际 ${r.status}`);
  }
  const r21 = await srv.api('POST', '/api/managed-browser/annotations', {
    profileId: 'default',
    tabId,
    kind: 'selection',
    title: 'T',
    url: `${targetSrv.baseURL}/page-b`,
    snippet: 's21',
    comment: 'c21',
  });
  assert.equal(r21.status, 400, `第 21 条须返 400，实际 ${r21.status}: ${r21.text}`);
  assert.equal(r21.json?.code, 'MB_INVALID_INPUT');

  // 9) 32 KiB 字节上限（先清空，写入多条逼近 32 KiB，超限时返 413 MB_PAYLOAD_TOO_LARGE）
  const clr = await srv.api('DELETE', `/api/managed-browser/annotations?profileId=default&tabId=${encodeURIComponent(tabId)}`);
  assert.equal(clr.status, 200);
  assert.equal(clr.json?.cleared, true);
  assert.equal(clr.json?.count, 0);
  assert.equal(clr.json?.bytes, 0);

  let hit413 = false;
  for (let i = 1; i <= 20; i += 1) {
    const bigItem = await srv.api('POST', '/api/managed-browser/annotations', {
      profileId: 'default',
      tabId,
      kind: 'selection',
      title: 'L'.repeat(180),
      url: `${targetSrv.baseURL}/page-b`,
      snippet: '中'.repeat(900), // 2700 UTF-8 字节
      comment: '评'.repeat(900), // 2700 UTF-8 字节
    });
    if (bigItem.status === 413) {
      assert.equal(bigItem.json?.code, 'MB_PAYLOAD_TOO_LARGE');
      hit413 = true;
      break;
    }
    assert.equal(bigItem.status, 201, `未超 32 KiB 时须返 201，实际 ${bigItem.status}: ${bigItem.text}`);
  }
  assert.equal(hit413, true, '累加评论总字节超过 32 KiB 时必须触发 413 MB_PAYLOAD_TOO_LARGE');
  await srv.api('DELETE', `/api/managed-browser/annotations?profileId=default&tabId=${encodeURIComponent(tabId)}`);
});

test('T19 [评论采集·空划选 400、annotations/mode 并发冲突 409 MB_CAPTURE_BUSY 与敏感控件脱敏]（§6.1, §6.4, T15）', async () => {
  const tabId = await ensureRunningOn('/sensitive-form');

  // 1) 未知 tabId -> 404 MB_TAB_NOT_FOUND
  const badTab = await srv.api('POST', '/api/managed-browser/annotations/capture', {
    profileId: 'default',
    tabId: 'missing-tab-99',
    mode: 'selection',
  });
  assert.equal(badTab.status, 404);
  assert.equal(badTab.json?.code, 'MB_TAB_NOT_FOUND');

  // 2) 页面无划选内容时 mode="selection" -> 400 MB_EMPTY_SELECTION
  const emptySel = await srv.api('POST', '/api/managed-browser/annotations/capture', {
    profileId: 'default',
    tabId,
    mode: 'selection',
  });
  assert.equal(emptySel.status, 400, `无划选内容须返 400，实际 ${emptySel.status}: ${emptySel.text}`);
  assert.equal(emptySel.json?.code, 'MB_EMPTY_SELECTION');

  // 3) 标注模式开启/退出往返 & 与 element 点选并发冲突返 409 MB_CAPTURE_BUSY
  const modeOn = await srv.api('POST', '/api/managed-browser/annotations/mode', {
    profileId: 'default',
    tabId,
    active: true,
  });
  assert.equal(modeOn.status, 200, `开启标注模式须返 200，实际 ${modeOn.status}: ${modeOn.text}`);
  assert.equal(modeOn.json?.modeActive, true);
  assert.equal(modeOn.json?.tabId, tabId);

  const modeOff = await srv.api('POST', '/api/managed-browser/annotations/mode', {
    profileId: 'default',
    tabId,
    active: false,
  });
  assert.equal(modeOff.status, 200);
  assert.equal(modeOff.json?.modeActive, false);

  // 发起一个挂起的 element capture，再并发调用 capture 与 annotations/mode { active: true } -> 均返 409 MB_CAPTURE_BUSY
  const capturePromise = srv.api('POST', '/api/managed-browser/annotations/capture', {
    profileId: 'default',
    tabId,
    mode: 'element',
  });
  await sleep(250);

  const busyCapture = await srv.api('POST', '/api/managed-browser/annotations/capture', {
    profileId: 'default',
    tabId,
    mode: 'element',
  });
  assert.equal(busyCapture.status, 409, `并发 capture 须返 409，实际 ${busyCapture.status}: ${busyCapture.text}`);
  assert.equal(busyCapture.json?.code, 'MB_CAPTURE_BUSY');

  const busyMode = await srv.api('POST', '/api/managed-browser/annotations/mode', {
    profileId: 'default',
    tabId,
    active: true,
  });
  assert.equal(busyMode.status, 409, `与进行中 capture 冲突开 mode 须返 409，实际 ${busyMode.status}: ${busyMode.text}`);
  assert.equal(busyMode.json?.code, 'MB_CAPTURE_BUSY');

  // 跳转销毁标签上下文解除挂起 capture -> 应收敛为 409 MB_TAB_CLOSED
  await srv.api('POST', '/api/managed-browser/navigate', {
    profileId: 'default',
    tabId,
    url: `${targetSrv.baseURL}/page-a`,
  });
  const endedCapture = await capturePromise;
  assert.equal(endedCapture.status, 409, `点选期间跳页销毁应返 409 MB_TAB_CLOSED，实际 ${endedCapture.status}: ${endedCapture.text}`);
  assert.equal(endedCapture.json?.code, 'MB_TAB_CLOSED');

  // 4) 写入包含敏感控件特征（password / hidden / otp / 密钥）的评论项并经接口校验脱敏结果绝不出现真实机密且替换为 [已隐藏敏感输入]
  const sensPost = await srv.api('POST', '/api/managed-browser/annotations', {
    profileId: 'default',
    tabId,
    kind: 'element',
    title: 'Sensitive Form Page',
    url: `${targetSrv.baseURL}/sensitive-form`,
    selector: 'input[type="password"]#pwd-field',
    elementLabel: '密码输入框 (password)',
    snippet: 'R331B_SUPER_SECRET_PWD_123',
    comment: '检查密码框校验提示',
  });
  assert.equal(sensPost.status, 201);
  assert.equal(sensPost.text.includes('R331B_SUPER_SECRET_PWD_123'), false, '敏感密码控件摘录绝不可原样保留敏感值');
  assert.equal(sensPost.json?.item?.snippet, '[已隐藏敏感输入]', '敏感控件摘录须统一替换为 [已隐藏敏感输入]');
});

test('T20 [格式化·annotations/format 动态反引号围栏、定界提示、文本清洗、headerNote <= 1 KiB 与双上限]（§1.1, §1.3, §6.2, T15）', async () => {
  // 1) 正常格式化：含三反引号多行摘录、控制符/零宽/BiDi 字符、行内反引号与 headerNote
  const dirtySnippet = '第一行 `inline`\n```js\nconsole.log("attack");\n```\n含\u200b零宽与\u202e反转\x07控制';
  const okRes = await srv.api('POST', '/api/managed-browser/annotations/format', {
    headerNote: '请优先修复样式问题',
    items: [
      {
        kind: 'element',
        title: '标题\n含换行与`反引号`\u202e控制',
        url: 'https://example.com/demo',
        snippet: dirtySnippet,
        selector: '#btn',
        elementLabel: '提交按钮',
        comment: '按钮间距偏小',
      },
      {
        kind: 'selection',
        title: '第二页',
        url: 'about:blank',
        snippet: '普通正文',
        comment: '这里文字有错别字',
      },
    ],
  });
  assert.equal(okRes.status, 200, `format 须返 200，实际 ${okRes.status}: ${okRes.text}`);
  assertNoStoreJson(okRes, 'annotations/format');
  assert.equal(okRes.json?.ok, true);
  assert.equal(okRes.json?.count, 2);
  const text = String(okRes.json?.promptText || '');
  assert.ok(text.length > 0);
  // 动态加长围栏（原文含 ```，输出须用至少 4 个反引号 ```` 包裹以防围栏逃逸）
  assert.ok(text.includes('````'), `含三反引号的多行摘录必须升级使用至少 4 个反引号围栏，实际:\n${text}`);
  // 控制符/零宽/BiDi 字符必须彻底剥离
  assert.equal(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff\u2028\u2029]/.test(text), false, '格式化输出不得残留任何控制/零宽/BiDi 字符');
  assert.ok(text.includes('请优先修复样式问题'));
  assert.ok(text.includes('按钮间距偏小'));

  // 2) 空 items / 21 条 items / 空 comment / headerNote > 500 字符 / headerNote <= 500 字符但 UTF-8 > 1 KiB -> 400 MB_INVALID_INPUT
  const validItem = { kind: 'selection', title: 't', url: 'https://example.com/', snippet: 's', comment: 'ok' };
  for (const [label, body] of [
    ['空数组', { items: [] }],
    ['21 条超限', { items: Array.from({ length: 21 }, () => ({ ...validItem })) }],
    ['空白 comment', { items: [{ ...validItem, comment: '   \t  ' }] }],
    ['超 1000 字符 comment', { items: [{ ...validItem, comment: 'a'.repeat(1001) }] }],
    ['headerNote 超 500 字符', { items: [validItem], headerNote: 'a'.repeat(501) }],
    ['headerNote 400 中文字符（1200 字节 > 1 KiB）', { items: [validItem], headerNote: '中'.repeat(400) }],
  ]) {
    const r = await srv.api('POST', '/api/managed-browser/annotations/format', body);
    assert.equal(r.status, 400, `[${label}] 须返 400，实际 ${r.status}: ${r.text}`);
    assert.equal(r.json?.code, 'MB_INVALID_INPUT', `[${label}] code`);
  }

  // 3) 非法 URL -> 400 MB_URL_FORBIDDEN
  const badUrl = await srv.api('POST', '/api/managed-browser/annotations/format', {
    items: [{ ...validItem, url: 'file:///etc/passwd' }],
  });
  assert.equal(badUrl.status, 400);
  assert.equal(badUrl.json?.code, 'MB_URL_FORBIDDEN');

  // 4) items 序列化超 32 KiB（但总请求体 <= 34 KiB）-> 413 MB_PAYLOAD_TOO_LARGE
  const heavyItems = Array.from({ length: 12 }, (_, idx) => ({
    kind: 'selection',
    title: `T${idx}`,
    url: 'https://example.com/x',
    snippet: '中'.repeat(500), // 1500B
    comment: '评'.repeat(500), // 1500B -> 每条 > 3000B，12 条 > 36 KiB 或取 11 条约 33.5 KiB
  })).slice(0, 11);
  const rawPayload = JSON.stringify({ items: heavyItems });
  assert.ok(Buffer.byteLength(rawPayload, 'utf8') > 32768 && Buffer.byteLength(rawPayload, 'utf8') < 34816, '构造体须落在 (32 KiB, 34 KiB) 区间检验独立上限');
  const over32 = await srv.api('POST', '/api/managed-browser/annotations/format', rawPayload);
  assert.equal(over32.status, 413, `items 序列化超 32 KiB 须返 413，实际 ${over32.status}: ${over32.text}`);
  assert.equal(over32.json?.code, 'MB_PAYLOAD_TOO_LARGE');
});

test('T21 [实时流·GET /annotations/events SSE 实时推送、8 路并发上限第 9 路 429 与断连回收]（§6.4, T15）', async () => {
  const tabId = await ensureRunningOn('/page-a');
  const streams = [];

  try {
    // 1) 未知 tabId -> 404 MB_TAB_NOT_FOUND
    const badStream = await openSse(srv.port, { path: '/api/managed-browser/annotations/events?profileId=default&tabId=nonexistent-tab-sse' });
    assert.equal(badStream.status, 404);
    const badText = await badStream.readBodyText();
    badStream.close();
    assert.equal(JSON.parse(badText).code, 'MB_TAB_NOT_FOUND');

    // 2) 建立 8 条 SSE 连接成功（其中第 1 条省略 tabId 订阅全 profileId 事件）
    for (let i = 0; i < 8; i += 1) {
      const p = i === 0
        ? '/api/managed-browser/annotations/events?profileId=default'
        : `/api/managed-browser/annotations/events?profileId=default&tabId=${encodeURIComponent(tabId)}`;
      const s = await openSse(srv.port, { path: p });
      assert.equal(s.status, 200, `第 ${i + 1} 条评论 SSE 连接须返 200，实际 ${s.status}`);
      assert.ok(String(s.headers['content-type'] || '').includes('text/event-stream'));
      assert.ok(String(s.headers['cache-control'] || '').includes('no-store'));
      streams.push(s);
    }

    // 3) 第 9 条并发连接 -> 429 MB_TOO_MANY_STREAMS
    const ninth = await openSse(srv.port, { path: '/api/managed-browser/annotations/events?profileId=default' });
    assert.equal(ninth.status, 429, `第 9 条并发评论 SSE 须返 429，实际 ${ninth.status}`);
    const ninthBody = await ninth.readBodyText();
    ninth.close();
    assert.equal(JSON.parse(ninthBody).code, 'MB_TOO_MANY_STREAMS');

    // 4) 写入一条评论 -> 订阅流立收 event: annotations_changed
    const created = await srv.api('POST', '/api/managed-browser/annotations', {
      profileId: 'default',
      tabId,
      kind: 'selection',
      title: 'SSE Page',
      url: `${targetSrv.baseURL}/page-a`,
      snippet: 'SSE 推送验证文本',
      comment: '实时同步检查',
    });
    assert.equal(created.status, 201);

    const evt = await streams[0].nextEvent((e) => e.event === 'annotations_changed' && e.json?.count === 1, 5_000);
    assert.equal(evt.json?.profileId, 'default');
    assert.equal(evt.json?.tabId, tabId);
    assert.equal(evt.json?.items?.[0]?.comment, '实时同步检查');

    // 5) 断开 1 条连接后名额立即回收，新连接重新建立成功 200
    streams.pop().close();
    await sleep(200);
    const recovered = await openSse(srv.port, { path: '/api/managed-browser/annotations/events?profileId=default' });
    assert.equal(recovered.status, 200, `断连回收后新 SSE 连接应再次成功 200，实际 ${recovered.status}`);
    streams.push(recovered);
  } finally {
    for (const s of streams) s.close();
    await srv.api('DELETE', `/api/managed-browser/annotations?profileId=default&tabId=${encodeURIComponent(tabId)}`).catch(() => {});
  }
});

test('T22 [安全·多标签评论单严格隔离与页面脏标题全字段清洗截断]（§1.3, §6.4, T15）', async () => {
  const tabA = await ensureRunningOn('/dirty-title');
  const newRes = await srv.api('POST', '/api/managed-browser/tabs/new', {
    profileId: 'default',
    url: `${targetSrv.baseURL}/page-b`,
  });
  assert.equal(newRes.status, 200);
  const tabB = newRes.json.tab.tabId;

  // 1) GET /tabs 与 handoff 对脏标题必须剥离控制符/零宽/BiDi 并截断 <= 200 字符
  const tabsRes = await srv.api('GET', '/api/managed-browser/tabs?profileId=default');
  assert.equal(tabsRes.status, 200);
  const dirtyTab = tabsRes.json.tabs.find((t) => t.tabId === tabA);
  assert.ok(dirtyTab, '应存在打开 /dirty-title 的标签页');
  assertCleanDisplayText(dirtyTab.title, 'dirtyTab.title');
  assert.ok(dirtyTab.title.length <= 200, `页面标题必须截断 <= 200 字符，实测 ${dirtyTab.title.length}`);
  assert.equal(dirtyTab.title.includes('\n'), false, '单行标题必须折叠换行');

  // 2) Tab A 写入评论，Tab B 必须严格隔离互不串页
  await srv.api('POST', '/api/managed-browser/annotations', {
    profileId: 'default',
    tabId: tabA,
    kind: 'selection',
    title: 'Tab A',
    url: `${targetSrv.baseURL}/dirty-title`,
    snippet: 'only in A',
    comment: '仅属于 Tab A',
  });

  const annA = await srv.api('GET', `/api/managed-browser/annotations?profileId=default&tabId=${encodeURIComponent(tabA)}`);
  const annB = await srv.api('GET', `/api/managed-browser/annotations?profileId=default&tabId=${encodeURIComponent(tabB)}`);
  assert.equal(annA.json?.count, 1);
  assert.equal(annB.json?.count, 0, 'Tab B 绝不可串出 Tab A 的评论单');

  await srv.api('DELETE', `/api/managed-browser/annotations?profileId=default&tabId=${encodeURIComponent(tabA)}`);
  await srv.api('POST', '/api/managed-browser/tabs/close', { profileId: 'default', tabId: tabB });
});
