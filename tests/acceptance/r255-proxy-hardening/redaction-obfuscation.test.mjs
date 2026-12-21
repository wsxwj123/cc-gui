// r255-proxy-hardening 黑盒验收（四）：ANSI/多行/空白/HTML/URL/JSON/零宽/混合拆分打码、防误伤与放行回归（C16–C21）
// 严禁在本文件中写入字面不可见字符；所有控制符/ANSI/零宽/BOM 一律采用 JS 转义写法。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import {
  scrubProxyEnv, assertSafePort, startUpstream, sendOnce, httpPost, msgBody, credsOf,
  anEvent, anMessageStart, anNormalTail, oaData, SSE_CT, MODEL, CLIENT_DUMMY_KEY,
  assertJsonErr, assertSseErr, assertNoSecretWindows, assertNoReadableSecret,
  assertNoAnsiEscape, assertNoLoneSurrogate, collectResponseTexts,
} from './lib.mjs';

scrubProxyEnv();

const anMod = await import(new URL('../../../server/services/anthropic-proxy.js', import.meta.url).href);
const oaMod = await import(new URL('../../../server/services/openai-proxy.js', import.meta.url).href);

const anUp = await startUpstream();
const oaUp = await startUpstream();
const anPort = assertSafePort(await anMod.startAnthropicProxy(0), 'Anthropic 代理');
const oaPort = assertSafePort(await oaMod.startOpenAIProxy(0), 'OpenAI 代理');

// 含 + / = 等 URL 与 JSON 敏感字符的 40+ 字测试密钥
const KEY = 'sk-r255+ab/CD=ef0123456789ABCDEFghijKL99';
assert.ok(KEY.length >= 40);

const targets = [
  {
    name: 'Anthropic',
    up: anUp,
    call: (stream = false, opts = {}) =>
      httpPost(anPort, { path: '/v1/messages?beta=true', body: msgBody({ stream }), ...opts }),
    config: (k) => anMod.setAnthropicUpstream({ baseURL: `http://127.0.0.1:${anUp.port}`, authToken: k }),
  },
  {
    name: 'OpenAI',
    up: oaUp,
    call: (stream = false, opts = {}) =>
      httpPost(oaPort, { path: '/v1/messages', body: msgBody({ stream }), ...opts }),
    config: (k) => oaMod.setOpenAIUpstream({ baseURL: `http://127.0.0.1:${oaUp.port}/v1`, apiKey: k, model: MODEL }),
  },
];

function resetDefaultKeys() {
  for (const t of targets) t.config(KEY);
}
resetDefaultKeys();

after(async () => {
  await Promise.all([anUp.close(), oaUp.close()]);
});

/** 按步长切分字符串（每片 <= step 字，默认 7 字以破坏连续 8 字窗口） */
function splitBy(str, step = 7) {
  const parts = [];
  for (let i = 0; i < str.length; i += step) parts.push(str.slice(i, i + step));
  return parts;
}

/** 对字符串每第 stride 个字符做 JSON \uXXXX 转义（并将 / 转为 \/） */
function jsonUnicodeEscape(str, stride = 6) {
  let out = '';
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '/') {
      out += '\\/';
    } else if (i > 0 && i % stride === 0) {
      out += `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`;
    } else {
      out += ch;
    }
  }
  return out;
}

/** 对字符串每隔 stride 个字符以及 + / = 空格做 URL %XX 编码 */
function urlPercentBreak(str, stride = 6) {
  let out = '';
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if ('+/= '.includes(ch) || (i > 0 && i % stride === 0)) {
      out += `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`;
    } else {
      out += ch;
    }
  }
  return out;
}

const T = { timeout: 30000 };

test('C16 ANSI / C1 转义拆分与外围包裹（原始、JSON \\u001b、URL %1B）：替换 *** 且无残余 ANSI 穿透', T, async () => {
  resetDefaultKeys();
  const chunks = splitBy(KEY, 7);
  const rawAnsiWrapped = `\u001b[31;1m${chunks.join('\u001b[0m')}\u001b[0m`;
  const c1AndOsc = chunks.map((c, i) => (i % 2 === 0 ? `${c}\u009b31m` : `${c}\u001b]0;t\u0007`)).join('');
  const pctAnsi = `%1B[31m${chunks.join('%1B[0m')}%1B[0m`;
  const jsonEscAnsiRaw = `{"error":{"type":"api_error","message":"bad \\u001b[31m${chunks.join('\\u001b[0m')}\\u001b[0m"}}`;

  // 1) 双代理覆盖 HTTP 400 / 500 / 200 error / 200 HTML
  for (const t of targets) {
    const cases = [
      ['HTTP 400 原始 ANSI', 400, JSON.stringify({ error: { message: `invalid ${rawAnsiWrapped}` } }), 'application/json'],
      ['HTTP 500 C1+OSC', 500, JSON.stringify({ error: { message: `err ${c1AndOsc}` } }), 'application/json'],
      ['HTTP 400 JSON \\u001b', 400, jsonEscAnsiRaw, 'application/json'],
      ['200 error URL %1B', 200, JSON.stringify({ error: { message: `quota ${pctAnsi}` } }), 'application/json'],
      ['200 HTML 原始 ANSI', 200, `<html><body><h1>Fail</h1><p>${rawAnsiWrapped}</p></body></html>`, 'text/html'],
    ];
    for (const [label, status, body, ct] of cases) {
      t.up.set((req, res) => sendOnce(res, status, body, ct));
      const r = await t.call(false);
      const all = collectResponseTexts(r);
      assert.ok(r.json?.type === 'error', `C16 ${t.name} ${label}: 应返回标准错误 JSON，实际 ${r.text.slice(0, 200)}`);
      const msg = r.json.error.message;
      assert.ok(msg.includes('***'), `C16 ${t.name} ${label}: 应替换为 ***，实际: ${msg}`);
      assertNoReadableSecret(all, KEY, `C16 ${t.name} ${label}`);
      assertNoAnsiEscape(msg, `C16 ${t.name} ${label}`);
      assertNoLoneSurrogate(msg, `C16 ${t.name} ${label}`);
    }
  }

  // 2) Anthropic SSE error 事件：message 与额外字段 detail 同时包含 ANSI 拆分凭证
  anUp.set((req, res) => {
    const sse = anMessageStart('msg_c16_sse') + anEvent('error', {
      type: 'error',
      error: { type: 'api_error', message: `sse ${rawAnsiWrapped}`, detail: `extra ${c1AndOsc}` },
    });
    sendOnce(res, 200, sse, SSE_CT);
  });
  const rSse = await targets[0].call(true);
  const { errEv, msg } = assertSseErr(rSse, { includes: ['***'] }, 'C16 Anthropic SSE error');
  assertNoReadableSecret(JSON.stringify(errEv.data), KEY, 'C16 Anthropic SSE error 数据');
  assertNoReadableSecret(rSse.text, KEY, 'C16 Anthropic SSE error 全文');
  assertNoAnsiEscape(msg, 'C16 Anthropic SSE error message');
  if (typeof errEv.data.error.detail === 'string') {
    assertNoAnsiEscape(errEv.data.error.detail, 'C16 Anthropic SSE error detail');
  }
});

test('C17 Anthropic 流式 SSE event: error 按每行 7 字拆入多行 data:（合法 JSON 与非 JSON 两种）：无法拼读出凭证', T, async () => {
  resetDefaultKeys();
  const keyPieces = splitBy(KEY, 7);

  // 1) 合法 JSON 多行 data:（按 JSON 空白换行且凭证每段 <= 7 字以 \n 拆开，SSE 拼接后 JSON.parse 合法）
  const validMultiJsonLines = [
    '{',
    '  "type": "error",',
    '  "error": {',
    '    "type": "api_error",',
    `    "message": ${JSON.stringify(`multiline ${keyPieces.join('\n')} end`)}`,
    '  }',
    '}',
  ];
  const validJsonMultiData = `event: error\n${validMultiJsonLines.map((line) => `data: ${line}`).join('\n')}\n\n`;
  anUp.set((req, res) => sendOnce(res, 200, anMessageStart('msg_c17_valid_json') + validJsonMultiData, SSE_CT));
  const rValidJson = await targets[0].call(true);
  assertSseErr(rValidJson, { includes: ['***'] }, 'C17 多行 data 合法 JSON');
  assertNoReadableSecret(collectResponseTexts(rValidJson), KEY, 'C17 多行 data 合法 JSON');

  // 2) JSON 字符串硬按每行 7 字拆入多条 data: 行（拼接后非合法 JSON，须走统一打码错误出口）
  const rawJson = JSON.stringify({
    type: 'error',
    error: { type: 'api_error', message: `hardcut ${KEY} end` },
  });
  const jsonHardCutData = `event: error\n${splitBy(rawJson, 7).map((line) => `data: ${line}`).join('\n')}\n\n`;
  anUp.set((req, res) => sendOnce(res, 200, anMessageStart('msg_c17_hardcut') + jsonHardCutData, SSE_CT));
  const rHardCut = await targets[0].call(true);
  assertSseErr(rHardCut, {}, 'C17 多行 data 硬切 JSON');
  assertNoReadableSecret(collectResponseTexts(rHardCut), KEY, 'C17 多行 data 硬切 JSON');

  // 3) 非 JSON 纯文本每行 7 字拆入多条 data: 行
  const plainMultiData = `event: error\n${keyPieces.map((p) => `data: ${p}`).join('\n')}\n\n`;
  anUp.set((req, res) => sendOnce(res, 200, anMessageStart('msg_c17_plain') + plainMultiData, SSE_CT));
  const rPlain = await targets[0].call(true);
  assertSseErr(rPlain, {}, 'C17 多行 data 非 JSON');
  assertNoReadableSecret(collectResponseTexts(rPlain), KEY, 'C17 多行 data 非 JSON');
});

test('C18 换行、\\r\\n、空格、字面转义换行/退格/换页与 HTML 标签每 7 字拆分凭证：整体替换为 ***', T, async () => {
  resetDefaultKeys();
  const parts = splitBy(KEY, 7);
  const byLf = parts.join('\n');
  const byCrLf = parts.join('\r\n');
  const bySpace = parts.join(' ');
  const byLiteralEsc = parts.map((p, i) => (i % 3 === 0 ? `${p}\\n` : i % 3 === 1 ? `${p}\\b` : `${p}\\f`)).join('');
  const byHtml = parts.map((p) => `<p>${p}</p>`).join('');

  for (const t of targets) {
    const cases = [
      ['JSON \\n 拆分', 400, JSON.stringify({ error: { message: `lf ${byLf}` } }), 'application/json'],
      ['JSON \\r\\n 拆分', 400, JSON.stringify({ error: { message: `crlf ${byCrLf}` } }), 'application/json'],
      ['JSON 空格拆分', 400, JSON.stringify({ error: { message: `sp ${bySpace}` } }), 'application/json'],
      ['JSON 字面 \\n/\\b/\\f 拆分', 400, JSON.stringify({ error: { message: `lit ${byLiteralEsc}` } }), 'application/json'],
      ['200 HTML <p> 拆分', 200, `<html><body>${byHtml}</body></html>`, 'text/html'],
    ];
    for (const [label, status, body, ct] of cases) {
      t.up.set((req, res) => sendOnce(res, status, body, ct));
      const r = await t.call(false);
      assert.ok(r.json?.type === 'error', `C18 ${t.name} ${label}: 应为标准错误 JSON`);
      assert.ok(r.json.error.message.includes('***'), `C18 ${t.name} ${label}: 应替换为 ***，实际: ${r.json.error.message}`);
      assertNoReadableSecret(collectResponseTexts(r), KEY, `C18 ${t.name} ${label}`);
    }
  }

  // Anthropic SSE error 块中用空格/换行拆分
  anUp.set((req, res) => {
    const sse = anMessageStart('msg_c18_sse') + anEvent('error', {
      type: 'error',
      error: { type: 'api_error', message: `sse split ${byCrLf}` },
    });
    sendOnce(res, 200, sse, SSE_CT);
  });
  const rSse = await targets[0].call(true);
  assertSseErr(rSse, { includes: ['***'] }, 'C18 Anthropic SSE 拆分');
  assertNoReadableSecret(collectResponseTexts(rSse), KEY, 'C18 Anthropic SSE 拆分');
});

test('C19 URL %XX 编码与 JSON \\uXXXX / \\/ 转义拆分及非法百分号（%80、%C0%AF、%C3%2F）容错', T, async () => {
  // 1) 标准 KEY 的 URL 百分号编码与 JSON \uXXXX / \/ 转义
  resetDefaultKeys();
  const urlEncoded = urlPercentBreak(KEY, 6);
  const jsonEscaped = jsonUnicodeEscape(KEY, 6);

  for (const t of targets) {
    t.up.set((req, res) => sendOnce(res, 400, JSON.stringify({ error: { message: `url=${urlEncoded}` } }), 'application/json'));
    const rUrl = await t.call(false);
    assert.ok(rUrl.json?.type === 'error', `C19 ${t.name} URL 编码应为标准错误 JSON`);
    assert.ok(rUrl.json.error.message.includes('***'), `C19 ${t.name} URL 编码应替换为 ***`);
    assertNoSecretWindows(rUrl.text, urlEncoded, `C19 ${t.name} URL 编码态`, 8);
    assertNoReadableSecret(collectResponseTexts(rUrl), KEY, `C19 ${t.name} URL 解码态`);

    t.up.set((req, res) => sendOnce(res, 400, `{"error":{"message":"esc=${jsonEscaped}"}}`, 'application/json'));
    const rJson = await t.call(false);
    assert.ok(rJson.json?.type === 'error', `C19 ${t.name} JSON 转义应为标准错误 JSON`);
    assert.ok(rJson.json.error.message.includes('***'), `C19 ${t.name} JSON 转义应替换为 ***`);
    assertNoSecretWindows(rJson.text, jsonEscaped, `C19 ${t.name} JSON 转义态`, 8);
    assertNoReadableSecret(collectResponseTexts(rJson), KEY, `C19 ${t.name} JSON 解码态`);
  }

  // 2) 非法百分号序列 %80、%C0%AF 与 %C3%2F（紧随非法 %C3 后的合法 %2F 属于以 / 开头的凭证）
  const slashKey = '/r255+slash/Key=0123456789ABCDEFghijKL';
  const slashEncoded = urlPercentBreak(slashKey, 6); // 以 %2F 开头
  assert.ok(slashEncoded.startsWith('%2F'), '夹具自检：slashEncoded 应以 %2F 开头');

  for (const t of targets) {
    t.config(slashKey);
    const badPctMsg = `bad %80 and %C0%AF then %C3${slashEncoded} end`;
    t.up.set((req, res) => sendOnce(res, 400, JSON.stringify({ error: { message: badPctMsg } }), 'application/json'));
    const rBad = await t.call(false);
    assert.ok(rBad.json?.type === 'error', `C19 ${t.name} 非法百分号不得引发崩溃，实际 status=${rBad.status}`);
    assert.ok(rBad.json.error.message.includes('***'), `C19 ${t.name} 紧随 %C3 后的 %2F 凭证应正常打码，实际: ${rBad.json.error.message}`);
    assertNoReadableSecret(collectResponseTexts(rBad), slashKey, `C19 ${t.name} 非法百分号后的凭证`);
  }
  resetDefaultKeys();
});

test('C20 混合拆分（编码态 ANSI + 换行 + HTML + 零宽 U+200B/U+FEFF + %2F + \\uXXXX）与 16 MiB 报错摘要性能（P4 <500ms）', T, async () => {
  resetDefaultKeys();
  const segs = splitBy(KEY, 6);
  // 对同一凭证混合施加所有干扰/编码
  const mixed = [
    `%1B[31m${segs[0] ?? ''}`,
    `<span>${segs[1] ?? ''}</span>`,
    `\u200b${(segs[2] ?? '').replace(/\//g, '%2F').replace(/\+/g, '%2B')}\ufeff`,
    `\r\n${jsonUnicodeEscape(segs[3] ?? '', 2)}`,
    `\\u001b[0m${segs[4] ?? ''}`,
    `<p>${segs[5] ?? ''}</p>`,
    `\u200b${segs.slice(6).join('\n')}%1B[0m`,
  ].join('');

  for (const t of targets) {
    t.up.set((req, res) => sendOnce(res, 400, JSON.stringify({ error: { message: `combo ${mixed}` } }), 'application/json'));
    const r = await t.call(false);
    assert.ok(r.json?.type === 'error', `C20 ${t.name} 混合拆分应返回标准错误 JSON`);
    assert.ok(r.json.error.message.includes('***'), `C20 ${t.name} 混合拆分应替换为 ***，实际: ${r.json.error.message}`);
    assertNoReadableSecret(collectResponseTexts(r), KEY, `C20 ${t.name} 混合拆分`);
    assertNoAnsiEscape(r.json.error.message, `C20 ${t.name} 混合拆分 ANSI`);
    assertNoLoneSurrogate(r.json.error.message, `C20 ${t.name} 混合拆分代理对`);
  }

  // P4 性能预算：16 MiB 含编码拆分凭证的错误正文摘要与定稿 < 500 ms，无凭证泄露
  const bigErrBuf = Buffer.concat([
    Buffer.from('<html><body><p>gateway error</p>', 'utf8'),
    Buffer.alloc(16 * 1024 * 1024 - 512, 0x20),
    Buffer.from(`<p>${mixed}</p></body></html>`, 'utf8'),
  ]);
  anUp.set((req, res) => sendOnce(res, 502, bigErrBuf, 'text/html'));
  const rBig = await targets[0].call(false, { timeoutMs: 15000 });
  assert.ok(rBig.ms < 500, `C20/P4 16 MiB 错误正文摘要与定稿应在 500ms 内完成，实际 ${Math.round(rBig.ms)}ms`);
  assertJsonErr(rBig, { status: 502, retry: null }, 'C20/P4 16 MiB 错误正文');
  assertNoReadableSecret(collectResponseTexts(rBig), KEY, 'C20/P4 16 MiB 错误正文');
});

test('C21 防误伤与注释放行：普通报错、7 字片段、6 字短凭证跨空格词、无凭证 ANSI 错误块/纯注释/正常文本块逐字节不变', T, async () => {
  resetDefaultKeys();

  // 1) 普通报错与单独 7 字片段原样保留（双代理）
  const sevenPiece = KEY.slice(0, 7);
  for (const t of targets) {
    const safeCases = [
      [429, 'Too many requests'],
      [500, 'Out of disk'],
      [400, 'a < b && c > d'],
      [400, `fragment ${sevenPiece} only`],
    ];
    for (const [status, msg] of safeCases) {
      t.up.set((req, res) => sendOnce(res, status, JSON.stringify({ error: { message: msg } }), 'application/json'));
      assertJsonErr(await t.call(false), { status, retry: null, exact: msg }, `C21 ${t.name} 防误伤 ${msg}`);
    }
  }

  // 2) 配置 6 字短凭证：跨空格普通词不误伤，完整连续出现仍正常打码
  const shortKey = 'tooman';
  for (const t of targets) {
    t.config(shortKey);
    t.up.set((req, res) => sendOnce(res, 400, JSON.stringify({ error: { message: 'too man requests' } }), 'application/json'));
    assertJsonErr(await t.call(false), { status: 400, retry: null, exact: 'too man requests' }, `C21 ${t.name} 短凭证不误伤跨空格词`);

    t.up.set((req, res) => sendOnce(res, 400, JSON.stringify({ error: { message: `leaked ${shortKey} here` } }), 'application/json'));
    const rHit = await t.call(false);
    assertJsonErr(rHit, { status: 400, retry: null, includes: ['***'], excludes: [shortKey] }, `C21 ${t.name} 完整短凭证仍打码`);
  }
  resetDefaultKeys();

  // 3) 认证头隔离：上游应收到配置凭证而非调用方占位头
  let seenCreds = [];
  anUp.set((req, res, rec) => {
    seenCreds = credsOf(rec);
    sendOnce(res, 400, JSON.stringify({ error: { message: `echo client ${CLIENT_DUMMY_KEY}` } }), 'application/json');
  });
  const rIso = await targets[0].call(false, { headers: { 'x-api-key': CLIENT_DUMMY_KEY } });
  assert.ok(seenCreds.includes(KEY) && !seenCreds.includes(CLIENT_DUMMY_KEY), `C21 上游应收到配置凭证而非占位头，实际 ${JSON.stringify(seenCreds)}`);
  assertJsonErr(rIso, { status: 400, retry: null, includes: [CLIENT_DUMMY_KEY] }, 'C21 调用方占位头不属于真实上游凭证');

  // 4) Anthropic 流式 SSE 三类逐字节不变：无凭证带 ESC[31m 错误块、纯注释 : key <KEY>、正常文本块含凭证
  const cleanAnsiErrSse = anMessageStart('msg_c21_ansi')
    + anEvent('error', { type: 'error', error: { type: 'overloaded_error', message: '\u001b[31mserver busy\u001b[0m' } });
  anUp.set((req, res) => sendOnce(res, 200, cleanAnsiErrSse, SSE_CT));
  const rCleanAnsi = await targets[0].call(true);
  assert.equal(rCleanAnsi.status, 200);
  assert.ok(rCleanAnsi.buf.equals(Buffer.from(cleanAnsiErrSse, 'utf8')), 'C21 无凭证带 ANSI 的错误块应逐字节不变');

  const commentAndNormalSse = anMessageStart('msg_c21_keep')
    + `: key ${KEY}\n\n`
    + anNormalTail(`用户主动粘贴的凭证: ${KEY}`);
  anUp.set((req, res) => sendOnce(res, 200, commentAndNormalSse, SSE_CT));
  const rKeep = await targets[0].call(true);
  assert.equal(rKeep.status, 200);
  assert.ok(rKeep.buf.equals(Buffer.from(commentAndNormalSse, 'utf8')), 'C21 纯注释与含凭证正常内容块应逐字节不变');
});
