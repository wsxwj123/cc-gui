// r398-remote-tunnel-accel 黑盒验收（C 组）：远程历史语义投影 compact=1 与单工具全文按需读取 tool-payload
// 覆盖：T10–T13（BH-16 ~ BH-20）
// 依据：.devflow/INTERFACE-r398-remote-tunnel-accel.md §3、§7、§8 C
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {
  httpRaw,
  newUuid,
  startIsolatedServer,
  tunnelHeaders,
} from './helpers/harness.mjs';

function findToolInMessages(messages, toolUseId) {
  for (const msg of (messages || [])) {
    const tools = msg.toolCalls || msg.tools || [];
    for (const t of tools) {
      if (t && (t.id === toolUseId || t.result?.toolUseId === toolUseId)) return t;
    }
    if (Array.isArray(msg.content)) {
      for (const b of msg.content) {
        if (b && b.id === toolUseId) return b;
      }
    }
  }
  return null;
}

function hasLoneSurrogateAtEnd(str) {
  if (typeof str !== 'string' || str.length === 0) return false;
  const lastCode = str.charCodeAt(str.length - 1);
  return lastCode >= 0xd800 && lastCode <= 0xdbff;
}

function hasStringContaining(val, needle) {
  if (typeof val === 'string') return val.includes(needle);
  if (Array.isArray(val)) return val.some((item) => hasStringContaining(item, needle));
  if (val && typeof val === 'object') {
    return Object.values(val).some((v) => hasStringContaining(v, needle));
  }
  return false;
}

let srv;
let wsA;
let wsB;
let sessMain;
let sessOther;
let subAgentId;

const BASH_OUTPUT_5000 = `${'X'.repeat(1023)}🚀${'Y'.repeat(3975)}`; // index 1023-1024 为 UTF-16 代理对，总长 5000 UTF-16 码元
const BASH_LONG_CMD = `echo "${'cmd-arg-'.repeat(200)}"`; // > 1600 码元，测试关键元字段本身截断
const WRITE_CONTENT_5000 = `// 中文内容测试\n${'const line = 1234567890;\n'.repeat(210)}`;
const BIG_ARRAY_200 = Array.from({ length: 200 }, (_, i) => `item-${i}-${'v'.repeat(30)}`);
const BIG_IMAGE_B64 = Buffer.alloc(78 * 1024, 0x61).toString('base64'); // ~104 KiB (> 65536 chars)
const LONG_TODO_TEXT = `计划待办细节：${'保留完整不截断-'.repeat(220)}`;
const LONG_PLAN_TEXT = `# 完整实施计划\n${'计划步骤条目内容说明。\n'.repeat(150)}`;
const LONG_THINKING = `深度推理过程：${'思考步骤记录。'.repeat(260)}`;
const SUB_BASH_OUTPUT = `SUB_HEAD_${'Z'.repeat(2600)}_SUB_TAIL_MARKER`;

const IDS = {
  bashLong: 'toolu_r398_bash_long',
  writeLong: 'toolu_r398_write_long',
  arrayBig: 'toolu_r398_array_big',
  imgOnly: 'toolu_r398_img_only',
  imgAndText: 'toolu_r398_img_and_text',
  todoExempt: 'toolu_r398_todo_exempt',
  planExempt: 'toolu_r398_plan_exempt',
  askExempt: 'toolu_r398_ask_exempt',
  gatewayFmt: 'call_openai.v1:chunk-01_ok',
  otherSessTool: 'toolu_r398_other_sess',
  subBash: 'toolu_r398_sub_bash',
};

let cnWritePath = '';

test.before(async () => {
  srv = await startIsolatedServer({ tag: 'history-compact', enableFakeCloudflared: true });
  wsA = srv.createWorkspace('compact-ws-a');
  wsB = srv.createWorkspace('compact-ws-b');
  cnWritePath = path.join(wsA.cwd, '中文 目录', '长 文档 报告.txt');

  sessMain = srv.seedSession(wsA, {
    title: 'R398历史投影主会话',
    turns: [
      {
        q: '执行重工具操作并返回超长输出、超长写入、超大数组、大截图与状态工具',
        thinking: LONG_THINKING,
        tools: [
          {
            id: IDS.bashLong,
            name: 'Bash',
            input: { command: BASH_LONG_CMD, description: '运行超长输出脚本' },
            result: BASH_OUTPUT_5000,
          },
          {
            id: IDS.writeLong,
            name: 'Write',
            input: { file_path: cnWritePath, content: WRITE_CONTENT_5000 },
            result: `Wrote ${cnWritePath}`,
          },
          {
            id: IDS.arrayBig,
            name: 'CustomBatchTool',
            input: {
              file_path: cnWritePath,
              items: BIG_ARRAY_200,
              nested: { a: 'n'.repeat(1500), b: 'm'.repeat(1500), c: 'k'.repeat(1500) },
            },
            result: 'batch ok',
          },
          {
            id: IDS.imgOnly,
            name: 'Read',
            input: { file_path: path.join(wsA.cwd, 'shot.png') },
            result: [
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: BIG_IMAGE_B64 } },
            ],
          },
          {
            id: IDS.imgAndText,
            name: 'Read',
            input: { file_path: path.join(wsA.cwd, 'shot2.png') },
            result: [
              { type: 'text', text: `IMG_DESC_${'T'.repeat(2200)}` },
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: BIG_IMAGE_B64 } },
            ],
          },
          {
            id: IDS.todoExempt,
            name: 'TodoWrite',
            input: { todos: [{ content: LONG_TODO_TEXT, status: 'in_progress', activeForm: '进行中' }] },
            result: `Todo ok: ${LONG_TODO_TEXT}`,
          },
          {
            id: IDS.planExempt,
            name: 'ExitPlanMode',
            input: { plan: LONG_PLAN_TEXT },
            result: `Approved: ${LONG_PLAN_TEXT}`,
          },
          {
            id: IDS.askExempt,
            name: 'AskUserQuestion',
            input: { questions: [{ question: LONG_TODO_TEXT, header: '确认', options: [{ label: '是', description: LONG_TODO_TEXT }] }] },
            result: `Answered: ${LONG_TODO_TEXT}`,
          },
          {
            id: IDS.gatewayFmt,
            name: 'Bash',
            input: { command: 'echo third-party-gateway' },
            result: `GW_RESULT_${'G'.repeat(2000)}`,
          },
        ],
        a: 'MAIN_TURN_ASSISTANT_TEXT_FULL_KEEP',
      },
    ],
  });

  subAgentId = `agent-${newUuid().slice(0, 8)}`;
  srv.writeSubagent(wsA, sessMain.sid, subAgentId, {
    tools: [
      {
        id: IDS.subBash,
        name: 'Bash',
        input: { command: 'echo subagent-big' },
        result: SUB_BASH_OUTPUT,
      },
    ],
    finalText: 'SUBAGENT_FINAL_TEXT',
  });

  sessOther = srv.seedSession(wsB, {
    title: 'R398另一会话',
    turns: [
      {
        q: '另一会话工具',
        tools: [
          {
            id: IDS.otherSessTool,
            name: 'Bash',
            input: { command: 'echo other' },
            result: 'OTHER_SESSION_SECRET_PAYLOAD',
          },
        ],
        a: 'OTHER_DONE',
      },
    ],
  });
});

test.after(async () => {
  if (srv) await srv.stop();
});

// ===========================================================================
// T10 [BH-16 / BH-17] 原样全量对照 vs compact=1 全语义投影规则（本机/standard/readonly-approve）
// ===========================================================================
test('T10 [BH-16/17] 未传 compact 全量不变；compact=1 精准截断文本/代理对/数组/4096B/64KiB 图并豁免状态工具', async () => {
  const basePath = `/api/sessions/${sessMain.sid}/messages?projectHash=${encodeURIComponent(wsA.hash)}`;

  // 1) BH-16: 不传 compact 与 compact=0 -> 100% 完整且无 _truncated
  const fullRes = await httpRaw(srv.port, { path: basePath });
  assert.equal(fullRes.status, 200, fullRes.text);
  const full = fullRes.json;
  assert.ok(!full.compacted, '未传 compact 时不应标记 compacted: true');

  const fullBash = findToolInMessages(full.messages, IDS.bashLong);
  const fullWrite = findToolInMessages(full.messages, IDS.writeLong);
  const fullImgOnly = findToolInMessages(full.messages, IDS.imgOnly);
  assert.ok(fullBash && fullWrite && fullImgOnly, '全量响应须包含全部工具调用');
  assert.equal(fullBash.result?.content, BASH_OUTPUT_5000, '未传 compact 时 Bash 输出须 100% 完整');
  assert.equal(fullWrite.input?.content, WRITE_CONTENT_5000, '未传 compact 时 Write 输入须 100% 完整');
  assert.equal(fullBash._truncated, undefined, '未传 compact 时不得存在 _truncated');
  assert.equal(fullWrite._truncated, undefined);
  assert.ok(Array.isArray(fullImgOnly.result?.images) && fullImgOnly.result.images.length >= 1, '全量响应须保留原始 images');

  const zeroRes = await httpRaw(srv.port, { path: `${basePath}&compact=0` });
  assert.equal(zeroRes.status, 200);
  assert.ok(!zeroRes.json?.compacted);
  assert.equal(findToolInMessages(zeroRes.json.messages, IDS.bashLong)?.result?.content, BASH_OUTPUT_5000);

  // 2) BH-17: 在本机、公网 standard、公网 readonly-approve 三种形态串行按需启动并校验 compact=1
  // 单服务端同时仅维护一路活跃托管隧道，完成当前档位全部断言后再切换下一档位
  const modeSteps = [
    ['本机直连', async () => ({})],
    ['公网 standard', async () => (await srv.startTunnelAndLogin('standard', 'r398-hist-std', 'R398!Hist#2026', '203.0.113.41')).headers()],
    ['公网 readonly-approve', async () => (await srv.startTunnelAndLogin('readonly-approve', 'r398-hist-ro', 'R398!Hist#2026', '203.0.113.42')).headers()],
  ];

  for (const [modeLabel, getHeaders] of modeSteps) {
    const headers = await getHeaders();
    const r = await httpRaw(srv.port, { path: `${basePath}&compact=1`, headers });
    assert.equal(r.status, 200, `${modeLabel} compact=1 应返 200，实际 ${r.status}: ${r.text}`);
    const j = r.json;
    assert.equal(j.compacted, true, `${modeLabel}: 顶层须附加 compacted: true`);
    assert.equal(j.messages.length, full.messages.length, `${modeLabel}: 消息条数须与全量一致`);
    assert.deepEqual(j.usageTotals, full.usageTotals, `${modeLabel}: usageTotals 须 100% 一致`);
    assert.deepEqual(j.historyStats, full.historyStats, `${modeLabel}: historyStats 须 100% 一致`);
    assert.deepEqual(j.turnIndex, full.turnIndex, `${modeLabel}: turnIndex 须 100% 一致`);

    // 正文与 thinking 完整保留
    assert.ok(r.text.includes('MAIN_TURN_ASSISTANT_TEXT_FULL_KEEP'), `${modeLabel}: 助手正文不可截断`);
    assert.ok(r.text.includes(LONG_THINKING), `${modeLabel}: thinking 不可截断`);

    // (a) 超长 Bash 输出 + UTF-16 代理对不劈裂 + 关键元字段 command >1024 也安全截断
    const cBash = findToolInMessages(j.messages, IDS.bashLong);
    assert.ok(cBash, `${modeLabel}: 应包含 Bash 工具`);
    assert.equal(cBash._truncated, true, `${modeLabel}: Bash 须标记 _truncated: true`);
    assert.equal(cBash.result?._truncated, true);
    assert.ok(cBash.result.content.length <= 1024, `${modeLabel}: Bash result.content 须 <=1024 码元，实际=${cBash.result.content.length}`);
    assert.equal(hasLoneSurrogateAtEnd(cBash.result.content), false, `${modeLabel}: 截断边界严禁劈裂 UTF-16 代理对`);
    assert.equal(cBash.result._fullChars, BASH_OUTPUT_5000.length, `${modeLabel}: _fullChars 须等于原 UTF-16 长度`);
    assert.equal(cBash.result._fullBytes, Buffer.byteLength(BASH_OUTPUT_5000, 'utf8'), `${modeLabel}: _fullBytes 须等于原 UTF-8 字节数`);
    assert.ok(String(cBash.input?.command || '').length <= 1024, `${modeLabel}: 超长关键元字段 command 亦须 <=1024 码元`);
    assert.equal(cBash._inputTruncated, true, `${modeLabel}: Bash 超长 command 须标记 _inputTruncated: true`);

    // (b) Write 保留完整中文空格 file_path，截断 content
    const cWrite = findToolInMessages(j.messages, IDS.writeLong);
    assert.ok(cWrite);
    assert.equal(cWrite.input?.file_path, cnWritePath, `${modeLabel}: Write 须完整保留含中文空格的 file_path`);
    assert.ok(String(cWrite.input?.content || '').length <= 1024, `${modeLabel}: Write content 须 <=1024 码元`);
    assert.equal(cWrite._truncated, true);
    assert.equal(cWrite._inputTruncated, true);
    assert.equal(typeof cWrite._inputFullChars, 'number');
    assert.equal(typeof cWrite._inputFullBytes, 'number');
    assert.ok(cWrite._inputFullBytes > 4096);

    // (c) 超大数组 + >4096B 嵌套 input 裁剪受控
    const cArr = findToolInMessages(j.messages, IDS.arrayBig);
    assert.ok(cArr);
    assert.equal(cArr._truncated, true);
    assert.equal(cArr._inputTruncated, true);
    if (Array.isArray(cArr.input?.items)) {
      assert.ok(cArr.input.items.length <= 30, `${modeLabel}: 超长数组须裁剪至 <=30 项`);
    }
    const serializedInputBytes = Buffer.byteLength(JSON.stringify(cArr.input || {}), 'utf8');
    assert.ok(serializedInputBytes <= 4096 + 512, `${modeLabel}: 裁剪后 input 序列化体积须受控，实际=${serializedInputBytes}`);

    // (d) 纯内联大图与图文混合大图均置 images=[] 并带 _omittedImages 与 _fullBytes
    const cImgOnly = findToolInMessages(j.messages, IDS.imgOnly);
    assert.deepEqual(cImgOnly.result?.images, [], `${modeLabel}: >64 KiB 内联图须置 images=[]`);
    assert.equal(cImgOnly.result?._omittedImages, 1, `${modeLabel}: _omittedImages 须为 1`);
    assert.equal(cImgOnly.result?._truncated, true);
    assert.equal(cImgOnly._truncated, true);
    assert.equal(typeof cImgOnly.result?._fullBytes, 'number', `${modeLabel}: 纯图截断须统一附带 result._fullBytes`);

    const cImgText = findToolInMessages(j.messages, IDS.imgAndText);
    assert.deepEqual(cImgText.result?.images, []);
    assert.equal(cImgText.result?._omittedImages, 1);
    assert.equal(cImgText.result?._truncated, true);
    assert.ok(cImgText.result._fullBytes > 2000);

    // (e) 状态工具豁免（100% 完整，无 _truncated）
    for (const [label, tid, expectedNeedle] of [
      ['TodoWrite', IDS.todoExempt, LONG_TODO_TEXT],
      ['ExitPlanMode', IDS.planExempt, LONG_PLAN_TEXT],
      ['AskUserQuestion', IDS.askExempt, LONG_TODO_TEXT],
    ]) {
      const t = findToolInMessages(j.messages, tid);
      assert.ok(t, `${modeLabel}: 须保留状态工具 ${label}`);
      assert.equal(t._truncated, undefined, `${modeLabel}: 状态工具 ${label} 严禁截断`);
      assert.equal(t.result?._truncated, undefined, `${modeLabel}: 状态工具 ${label} result 严禁截断`);
      assert.ok(hasStringContaining(t.input, expectedNeedle), `${modeLabel}: ${label} input 须完整保留`);
      assert.ok(String(t.result?.content || '').includes(expectedNeedle), `${modeLabel}: ${label} result 须完整保留`);
    }
  }
});

// ===========================================================================
// T11 [BH-18] 非法/重复 compact 返 400 HISTORY_INVALID_INPUT 与 ETag/historyVersion 隔离
// ===========================================================================
test('T11 [BH-18] 非法或重复 compact 返 400 HISTORY_INVALID_INPUT；compact=0 与 compact=1 ETag 严格隔离', async () => {
  const basePath = `/api/sessions/${sessMain.sid}/messages?projectHash=${encodeURIComponent(wsA.hash)}`;

  for (const bad of ['compact=invalid', 'compact=2', 'compact=true', 'compact=1&compact=1', 'compact=0&compact=1']) {
    const r = await httpRaw(srv.port, { path: `${basePath}&${bad}` });
    assert.equal(r.status, 400, `${bad} 必须返 400，实际 ${r.status}: ${r.text}`);
    assert.equal(r.json?.ok, false);
    assert.equal(r.json?.code, 'HISTORY_INVALID_INPUT', `${bad} code 须为 HISTORY_INVALID_INPUT`);
    assert.match(String(r.headers['cache-control'] || ''), /no-store/i);
  }

  const r0 = await httpRaw(srv.port, { path: `${basePath}&compact=0` });
  const r1 = await httpRaw(srv.port, { path: `${basePath}&compact=1` });
  assert.equal(r0.status, 200);
  assert.equal(r1.status, 200);
  const etag0 = r0.headers.etag;
  const etag1 = r1.headers.etag;
  assert.ok(etag0 && etag1, 'compact=0 与 compact=1 均须返回 ETag');
  assert.notEqual(etag0, etag1, 'compact=0 与 compact=1 的 ETag 必须不同');
  assert.notEqual(r0.json?.historyVersion, r1.json?.historyVersion, 'historyVersion 必须随 compact 维度隔离');

  // 持 compact=0 的 ETag 请求 compact=1 -> 200（不可误返 304）
  const rCross = await httpRaw(srv.port, { path: `${basePath}&compact=1`, headers: { 'If-None-Match': etag0 } });
  assert.equal(rCross.status, 200, '持 compact=0 的 ETag 请求 compact=1 不得误命中 304');
  assert.equal(rCross.json?.compacted, true);

  // 持 compact=1 的 ETag 重发 compact=1 -> 304 Not Modified
  const rHit = await httpRaw(srv.port, { path: `${basePath}&compact=1`, headers: { 'If-None-Match': etag1 } });
  assert.equal(rHit.status, 304, '持匹配 compact=1 ETag 须返 304');
  assert.equal(rHit.body.length, 0);
});

// ===========================================================================
// T12 [BH-19] 单工具全文按需读取（主会话 & 子代理，跨档位）、HEAD、304 与并发一致性
// ===========================================================================
test('T12 [BH-19] tool-payload 支持主会话与子代理全文读取（含原图）、多形式 304、HEAD 与并发一致', async () => {
  const mainBashEp = `/api/sessions/${sessMain.sid}/tool-payload/${IDS.bashLong}?projectHash=${encodeURIComponent(wsA.hash)}`;
  const mainImgEp = `/api/sessions/${sessMain.sid}/tool-payload/${IDS.imgOnly}?projectHash=${encodeURIComponent(wsA.hash)}`;
  const subEp = `/api/sessions/${subAgentId}/tool-payload/${IDS.subBash}?projectHash=${encodeURIComponent(wsA.hash)}`;

  const modeSteps = [
    ['本机', async () => ({})],
    ['standard', async () => (await srv.startTunnelAndLogin('standard', 'r398-tp-std', 'R398!TP#2026', '203.0.113.45')).headers()],
    ['readonly-approve', async () => (await srv.startTunnelAndLogin('readonly-approve', 'r398-tp-ro', 'R398!TP#2026', '203.0.113.46')).headers()],
  ];

  for (const [label, getHeaders] of modeSteps) {
    const hdrs = await getHeaders();
    const r = await httpRaw(srv.port, { path: mainBashEp, headers: hdrs });
    assert.equal(r.status, 200, `${label} 主会话 tool-payload 应返 200: ${r.text}`);
    assert.equal(r.json?.ok, true);
    assert.equal(r.json?.sessionId, sessMain.sid);
    assert.equal(r.json?.projectHash, wsA.hash);
    assert.equal(r.json?.toolUseId, IDS.bashLong);
    assert.equal(r.json?.name, 'Bash');
    assert.equal(r.json?.input?.command, BASH_LONG_CMD, `${label}: input 须为完整未截断值`);
    assert.equal(r.json?.result?.content, BASH_OUTPUT_5000, `${label}: result.content 须为完整 5000 码元`);
    assert.equal(
      String(r.headers['cache-control'] || '').toLowerCase(),
      'private, max-age=0, must-revalidate',
      `${label}: Cache-Control 须为 private, max-age=0, must-revalidate`,
    );
    assert.match(String(r.headers.etag || ''), /^W\/".+"$/, `${label}: ETag 须为弱 ETag W/"..."`);

    // HEAD 支持
    const rHead = await httpRaw(srv.port, { method: 'HEAD', path: mainBashEp, headers: hdrs });
    assert.equal(rHead.status, 200, `${label} HEAD tool-payload 应返 200`);
    assert.equal(rHead.body.length, 0);

    // 精确 / 强形式 / 多值 / * 均 304
    const etag = r.headers.etag;
    const strongEtag = etag.replace(/^W\//, '');
    for (const inm of [etag, strongEtag, `"other-tag", ${etag}`, '*']) {
      const r304 = await httpRaw(srv.port, { path: mainBashEp, headers: { ...hdrs, 'If-None-Match': inm } });
      assert.equal(r304.status, 304, `${label} If-None-Match=${inm} 应返 304，实际 ${r304.status}`);
      assert.equal(r304.body.length, 0);
    }

    // 子代理 tool-payload 全文读取
    const rSub = await httpRaw(srv.port, { path: subEp, headers: hdrs });
    assert.equal(rSub.status, 200, `${label} 子代理 tool-payload 应返 200: ${rSub.text}`);
    assert.equal(rSub.json?.sessionId, subAgentId);
    assert.equal(rSub.json?.result?.content, SUB_BASH_OUTPUT, `${label}: 子代理须返回完整未截断输出`);

    // 在 standard 隧道活跃期间完成原图完整返回与并发 6 路 single-flight 校验
    if (label === 'standard') {
      const rImg = await httpRaw(srv.port, { path: mainImgEp, headers: hdrs });
      assert.equal(rImg.status, 200, `standard 原图 tool-payload 应返 200: ${rImg.text}`);
      assert.ok(Array.isArray(rImg.json?.result?.images) && rImg.json.result.images.length === 1, 'tool-payload 须返回完整原始 images');
      assert.equal(rImg.json.result.images[0]?.data, BIG_IMAGE_B64, 'tool-payload 返回的图片 Base64 须逐字符完整');

      const concurrent = await Promise.all(
        Array.from({ length: 6 }, () => httpRaw(srv.port, { path: mainBashEp, headers: hdrs })),
      );
      for (const res of concurrent) {
        assert.equal(res.status, 200);
        assert.equal(res.json?.result?.content, BASH_OUTPUT_5000);
      }
    }
  }
});

// ===========================================================================
// T13 [BH-20] tool-payload 401/403/404/400/409 错误边界与第三方网关合法 ID 放行
// ===========================================================================
test('T13 [BH-20] tool-payload 鉴权 401、跨会话 404、非法参数 400、受限多余 query 403、子代理冲突 409 与第三方网关 ID 放行', async () => {
  const std = await srv.startTunnelAndLogin('standard', 'r398-tp-sec', 'R398!Sec#2026', '203.0.113.49');
  const mainBase = `/api/sessions/${sessMain.sid}/tool-payload`;

  // 1) 未登录外部请求 -> 401 统一未认证信封
  const r401 = await httpRaw(srv.port, {
    path: `${mainBase}/${IDS.bashLong}?projectHash=${encodeURIComponent(wsA.hash)}`,
    headers: tunnelHeaders(std.hostname, { cfIp: '203.0.113.50' }),
  });
  assert.equal(r401.status, 401, `未认证请求应返 401，实际 ${r401.status}`);
  assert.equal(r401.json?.error, 'unauthorized');
  assert.equal(r401.json?.authRequired, true);
  assert.match(String(r401.headers['cache-control'] || ''), /no-store/i);

  // 2) 跨会话探测（主会话 A 查会话 B 的 toolUseId）-> 404 TOOL_PAYLOAD_NOT_FOUND
  const rCross = await httpRaw(srv.port, {
    path: `${mainBase}/${IDS.otherSessTool}?projectHash=${encodeURIComponent(wsA.hash)}`,
    headers: std.headers(),
  });
  assert.equal(rCross.status, 404, `跨会话探测应返 404，实际 ${rCross.status}: ${rCross.text}`);
  assert.equal(rCross.json?.code, 'TOOL_PAYLOAD_NOT_FOUND');
  assert.equal(rCross.text.includes('OTHER_SESSION_SECRET_PAYLOAD'), false);

  // 3) 不存在会话 -> 404 SESSION_NOT_FOUND 且零绝对路径泄露
  const ghostSid = newUuid();
  const rGhost = await httpRaw(srv.port, {
    path: `/api/sessions/${ghostSid}/tool-payload/${IDS.bashLong}?projectHash=${encodeURIComponent(wsA.hash)}`,
  });
  assert.equal(rGhost.status, 404, `不存在会话应返 404，实际 ${rGhost.status}: ${rGhost.text}`);
  assert.equal(rGhost.json?.code, 'SESSION_NOT_FOUND');
  assert.equal(rGhost.text.includes(srv.home), false, '404 错误体不得泄露绝对路径');

  // 4) 非法 toolUseId / 缺失 projectHash / 重复 projectHash -> 400 HISTORY_INVALID_INPUT
  const badPaths = [
    `${mainBase}/a..b?projectHash=${encodeURIComponent(wsA.hash)}`,
    `${mainBase}/${encodeURIComponent('../etc')}?projectHash=${encodeURIComponent(wsA.hash)}`,
    `${mainBase}/${'a'.repeat(129)}?projectHash=${encodeURIComponent(wsA.hash)}`,
    `${mainBase}/bad%20space?projectHash=${encodeURIComponent(wsA.hash)}`,
    `${mainBase}/${IDS.bashLong}`,
    `${mainBase}/${IDS.bashLong}?projectHash=${encodeURIComponent(wsA.hash)}&projectHash=${encodeURIComponent(wsA.hash)}`,
  ];
  for (const ep of badPaths) {
    const r = await httpRaw(srv.port, { path: ep });
    assert.equal(r.status, 400, `非法请求 ${ep} 应返 400，实际 ${r.status}: ${r.text}`);
    assert.equal(r.json?.code, 'HISTORY_INVALID_INPUT', `非法请求 ${ep} code 须为 HISTORY_INVALID_INPUT`);
    assert.match(String(r.headers['cache-control'] || ''), /no-store/i);
  }

  // 5) 公网受限态附多余 query / 空段 / 嵌套键 -> 403
  for (const qs of [
    `projectHash=${encodeURIComponent(wsA.hash)}&extra=1`,
    `projectHash=${encodeURIComponent(wsA.hash)}&`,
    `projectHash=${encodeURIComponent(wsA.hash)}&a[b]=1`,
  ]) {
    const r403 = await httpRaw(srv.port, { path: `${mainBase}/${IDS.bashLong}?${qs}`, headers: std.headers() });
    assert.equal(r403.status, 403, `公网受限态多余参数 ?${qs} 应返 403，实际 ${r403.status}: ${r403.text}`);
  }

  // 6) 子代理归属项目冲突（传 wsB.hash 查归属 wsA 的子代理）-> 409 AGENT_OWNER_UNRESOLVED
  const r409 = await httpRaw(srv.port, {
    path: `/api/sessions/${subAgentId}/tool-payload/${IDS.subBash}?projectHash=${encodeURIComponent(wsB.hash)}`,
  });
  assert.equal(r409.status, 409, `子代理项目归属冲突应返 409，实际 ${r409.status}: ${r409.text}`);
  assert.equal(r409.json?.code, 'AGENT_OWNER_UNRESOLVED');

  // 7) 第三方网关格式合法 toolUseId（含 . 与 :，不含 ..）-> 200 正常放行
  const rGw = await httpRaw(srv.port, {
    path: `${mainBase}/${encodeURIComponent(IDS.gatewayFmt)}?projectHash=${encodeURIComponent(wsA.hash)}`,
    headers: std.headers(),
  });
  assert.equal(rGw.status, 200, `合法第三方网关 toolUseId 应返 200，实际 ${rGw.status}: ${rGw.text}`);
  assert.equal(rGw.json?.toolUseId, IDS.gatewayFmt);
  assert.ok(String(rGw.json?.result?.content || '').startsWith('GW_RESULT_'));
});
