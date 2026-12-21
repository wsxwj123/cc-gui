#!/usr/bin/env node
// r255-proxy-hardening 专项白盒单测(对应方案 §6 W1–W6)。
// 覆盖内部异常注入、proxy-timing 结算/作废边界、streamFromWeb 竞态状态机、
// readCapped 清理、openai-proxy 流式行缓冲边界、upstream-errors 4 阶段流水线与
// 零字面不可见字符检查、anthropic-proxy 边界切批与混合块/外围 ANSI 清理。
// 全程使用本机回环随机端口(0),严禁触碰受保护端口。
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  compileSecretMatcher, hasSecretInText, redactSecrets, parseJsonRedacted, stripAnsi, cleanMessageText,
  finalizeMessage, summarizeUpstreamBody, readCapped as readCappedBody,
  normalizeVisibleForScan, findNormalizedTailSplit,
  MESSAGE_UNPROCESSABLE, UNRECOGNIZED_PREFIX, UNREC_MAX_UNITS, PARSE_FAIL_MAX,
} from '../../server/utils/upstream-errors.js';
import { readCapped as readCappedRes } from '../../server/utils/read-capped.js';
import {
  streamOpenAIToAnthropic, streamFromWeb,
} from '../../server/services/openai-proxy.js';
import {
  redactSseBlock, startAnthropicProxy, setAnthropicUpstream,
} from '../../server/services/anthropic-proxy.js';
import {
  resetProxyTimingForTest, claimProxyTiming,
} from '../../server/utils/proxy-timing.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

let passed = 0;
const ok = (label) => { passed++; if (process.env.VERBOSE) console.log('ok', label); };

const KEY = 'sk-r255-test+ab/CD=0123456789abcdefABCDEF';
const noWindows = (text, secret, label) => {
  for (let i = 0; i + 8 <= secret.length; i++) {
    assert.ok(!text.includes(secret.slice(i, i + 8)), `${label}: 泄露凭证片段 ${i}`);
  }
};
const hasLoneSurrogate = (s) => {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 >= s.length) return true;
      const n = s.charCodeAt(i + 1);
      if (n < 0xdc00 || n > 0xdfff) return true;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
};

const fakeRes = (opts = {}) => ({
  headersSent: false,
  writableEnded: false,
  destroyed: false,
  status: 0,
  headers: {},
  body: '',
  writeHead(s, h) {
    if (opts.throwOnWriteHead) throw new Error('writeHead boom');
    this.status = s;
    this.headers = h || {};
    this.headersSent = true;
  },
  write(c) {
    const str = Buffer.isBuffer(c) ? c.toString('utf8') : String(c);
    if (opts.throwOnWriteMatch && str.includes(opts.throwOnWriteMatch)) {
      throw new Error('write boom');
    }
    this.body += str;
    return true;
  },
  end(c) {
    if (c) this.body += Buffer.isBuffer(c) ? c.toString('utf8') : String(c);
    if (opts.throwOnEnd) {
      this.writableEnded = true;
      throw new Error('end boom');
    }
    this.writableEnded = true;
  },
});

const extractMsgIdFromSse = (body) => {
  const m = /"id":"(msg_[^"]+)"/.exec(body);
  return m ? m[1] : null;
};

// 追踪未处理 rejection,确保 W3 零泄漏
const unhandled = [];
process.on('unhandledRejection', (err) => unhandled.push(err));

// ── W1: streamOpenAIToAnthropic 异常注入(读 ctx.secrets 抛异常) ────────────────
{
  const makeFakeUp = () => {
    const listeners = {};
    let stopped = 0;
    const up = {
      on(ev, cb) { listeners[ev] = cb; return up; },
      stop() { stopped++; },
      get stopped() { return stopped; },
      listeners,
    };
    return up;
  };
  const throwingCtx = () => ({
    get secrets() { throw new Error('injected secrets boom'); },
    startedAt: Date.now(),
  });

  // (1a) finish() 第 3 类分支 1: unrecParts.length > 0
  {
    const up = makeFakeUp();
    const res = fakeRes();
    streamOpenAIToAnthropic(up, res, 'test-model', throwingCtx());
    up.listeners.data(Buffer.from('not-a-json-line\n'));
    assert.throws(() => up.listeners.end(), /injected secrets boom/);
    assert.equal(res.writableEnded, true, 'W1a 必结束响应');
    assert.equal(res.status, 502);
    assert.equal(res.headers['x-should-retry'], 'false');
    assert.equal(JSON.parse(res.body).error.message, MESSAGE_UNPROCESSABLE);
    assert.ok(up.stopped >= 1, 'W1a 必调 stop()');
    ok('W1a finish unrecParts');
  }

  // (1b) finish() 第 3 类分支 2: !sawData (纯注释/空流)
  {
    const up = makeFakeUp();
    const res = fakeRes();
    streamOpenAIToAnthropic(up, res, 'test-model', throwingCtx());
    up.listeners.data(Buffer.from(': keepalive\n'));
    assert.throws(() => up.listeners.end(), /injected secrets boom/);
    assert.equal(res.writableEnded, true, 'W1b 必结束响应');
    assert.equal(res.status, 502);
    assert.equal(res.headers['x-should-retry'], 'false');
    assert.equal(JSON.parse(res.body).error.message, MESSAGE_UNPROCESSABLE);
    assert.ok(up.stopped >= 1, 'W1b 必调 stop()');
    ok('W1b finish !sawData');
  }

  // (1c) stopOverBudget(): started && parseFailures >= PARSE_FAIL_MAX
  {
    resetProxyTimingForTest();
    const up = makeFakeUp();
    const res = fakeRes();
    streamOpenAIToAnthropic(up, res, 'test-model', throwingCtx());
    up.listeners.data(Buffer.from('data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}\n'));
    const msgId = extractMsgIdFromSse(res.body);
    assert.ok(msgId, 'W1c 已发 message_start');
    const badChunk = Buffer.from('data: {bad\n'.repeat(PARSE_FAIL_MAX));
    assert.throws(() => up.listeners.data(badChunk), /injected secrets boom/);
    assert.equal(res.writableEnded, true, 'W1c 必结束响应');
    assert.ok(res.body.includes(MESSAGE_UNPROCESSABLE), 'W1c 已发头应写 SSE error 兜底文案');
    assert.ok(up.stopped >= 1, 'W1c 必调 stop()');
    assert.equal(claimProxyTiming(msgId), null, 'W1c 必作废 timingEntry');
    ok('W1c stopOverBudget');
  }

  // (1d) on('error'): !started 且读 ctx.secrets 抛错
  {
    const up = makeFakeUp();
    const res = fakeRes();
    streamOpenAIToAnthropic(up, res, 'test-model', throwingCtx());
    assert.throws(() => up.listeners.error(new Error('socket reset')), /injected secrets boom/);
    assert.equal(res.writableEnded, true, 'W1d 必结束响应');
    assert.equal(res.status, 502);
    assert.equal(res.headers['x-should-retry'], 'false');
    assert.equal(JSON.parse(res.body).error.message, MESSAGE_UNPROCESSABLE);
    assert.ok(up.stopped >= 1, 'W1d 必调 stop()');
    ok('W1d on(error)');
  }
}

// ── W2: finish() sentStop 计时守卫 ─────────────────────────────────────────────
{
  const runStream = (resOpts) => {
    resetProxyTimingForTest();
    const listeners = {};
    const up = { on(ev, cb) { listeners[ev] = cb; return up; }, stop() {} };
    const res = fakeRes(resOpts);
    streamOpenAIToAnthropic(up, res, 'test-model', { secrets: [KEY], startedAt: Date.now() });
    listeners.data(Buffer.from('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n'));
    const msgId = extractMsgIdFromSse(res.body);
    listeners.end();
    return { res, msgId };
  };

  // (2a) message_stop 之前写抛错(如写 message_delta 时抛) → 作废 timingEntry
  const rBefore = runStream({ throwOnWriteMatch: 'message_delta' });
  assert.ok(rBefore.msgId);
  assert.equal(rBefore.res.writableEnded, true, 'W2a 异常后必结束响应');
  assert.equal(claimProxyTiming(rBefore.msgId), null, 'W2a message_stop 前抛错必须作废 timingEntry');
  ok('W2a throw before message_stop aborts timing');

  // (2b) message_stop 之后 clientRes.end() 抛错 → 保留已结算 timingEntry
  const rAfter = runStream({ throwOnEnd: true });
  assert.ok(rAfter.msgId);
  const claimed = claimProxyTiming(rAfter.msgId);
  assert.ok(claimed && claimed.aborted === false, 'W2b message_stop 后 end 抛错应保留已结算 timingEntry');
  assert.ok(claimed.finishedMs >= claimed.requestStartMs);
  ok('W2b throw after message_stop preserves timing');
}

// ── W3: streamFromWeb 6 种竞态状态机 + readCapped 清理 ────────────────────────
{
  const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

  // (3a) 微任务前 stop()
  {
    let cancelCount = 0;
    const ws = new ReadableStream({
      pull(ctrl) { ctrl.enqueue(new Uint8Array([65])); },
      cancel() { cancelCount++; },
    });
    const s = streamFromWeb(ws);
    let dataCount = 0;
    let endCount = 0;
    let errCount = 0;
    s.on('data', () => dataCount++).on('end', () => endCount++).on('error', () => errCount++);
    s.stop();
    s.stop(); // 幂等
    await tick(20);
    assert.equal(cancelCount, 1, 'W3a 只取消一次');
    assert.equal(dataCount, 0);
    assert.equal(endCount, 0);
    assert.equal(errCount, 0);
    assert.equal(ws.locked, false, 'W3a 锁已释放');
    ok('W3a stop before microtask');
  }

  // (3b) 读中 stop(): 必须先 await cancel 再 releaseLock
  {
    const order = [];
    let releaseRead;
    const fakeReader = {
      read() { return new Promise((r) => { releaseRead = () => r({ done: true, value: undefined }); }); },
      async cancel() {
        await tick(15);
        order.push('cancel-done');
        releaseRead?.();
      },
      releaseLock() { order.push('releaseLock'); },
    };
    const fakeWs = { getReader: () => fakeReader };
    const s = streamFromWeb(fakeWs);
    let endCount = 0;
    s.on('end', () => endCount++);
    await tick(5);
    s.stop();
    await tick(35);
    assert.deepEqual(order, ['cancel-done', 'releaseLock'], 'W3b 先 cancel 完成再 releaseLock');
    assert.equal(endCount, 0, 'W3b stopped 优先于 done,不派发 end');
    ok('W3b stop mid-read order');
  }

  // (3c) 读完瞬间 stop(): finished 为真后 stop 不再触发无意义 cancel
  {
    let cancelCount = 0;
    const ws = new ReadableStream({
      start(ctrl) { ctrl.enqueue(new Uint8Array([65])); ctrl.close(); },
      cancel() { cancelCount++; },
    });
    const s = streamFromWeb(ws);
    let ended = false;
    s.on('end', () => { ended = true; s.stop(); });
    await tick(20);
    assert.equal(ended, true);
    s.stop();
    await tick(10);
    assert.equal(cancelCount, 0, 'W3c 已正常读完后 stop 不触发 cancel');
    assert.equal(ws.locked, false);
    ok('W3c stop after finished');
  }

  // (3d) listeners.data 抛错: 触发 cancel、派发 error、释放锁
  {
    let cancelCount = 0;
    const ws = new ReadableStream({
      pull(ctrl) { ctrl.enqueue(new Uint8Array([65])); },
      cancel() { cancelCount++; },
    });
    const s = streamFromWeb(ws);
    let caught = null;
    s.on('data', () => { throw new Error('data cb boom'); });
    s.on('error', (e) => { caught = e; });
    await tick(20);
    assert.equal(caught?.message, 'data cb boom', 'W3d 派发 listeners.error');
    assert.equal(cancelCount, 1, 'W3d 取消底层流');
    assert.equal(ws.locked, false, 'W3d 释放锁');
    ok('W3d data listener throw');
  }

  // (3e) listeners.end 抛错: 绝不误派发成 listeners.error
  {
    const ws = new ReadableStream({
      start(ctrl) { ctrl.close(); },
    });
    const s = streamFromWeb(ws);
    let errCount = 0;
    s.on('end', () => { throw new Error('end cb boom'); });
    s.on('error', () => { errCount++; });
    await tick(20);
    assert.equal(errCount, 0, 'W3e end 抛错不得误派发 error');
    assert.equal(ws.locked, false);
    ok('W3e end listener throw isolated');
  }

  // (3f) webStream == null: 直接安全派发 end
  {
    const s = streamFromWeb(null);
    let ended = false;
    let errCount = 0;
    s.on('end', () => { ended = true; }).on('error', () => { errCount++; });
    await tick(10);
    assert.equal(ended, true, 'W3f null 流安全触发 end');
    assert.equal(errCount, 0);
    ok('W3f null stream');
  }

  // (3g) readCapped (upstream-errors.js & read-capped.js) 超限与异常分支均先 cancel 再 releaseLock
  for (const kind of ['overflow', 'error']) {
    const order1 = [];
    const fakeR1 = {
      calls: 0,
      async read() {
        this.calls++;
        if (kind === 'error') throw new Error('read err');
        return { done: false, value: new Uint8Array(64) };
      },
      async cancel() { await tick(5); order1.push('cancel'); },
      releaseLock() { order1.push('releaseLock'); },
    };
    const r1 = await readCappedBody({ getReader: () => fakeR1 }, 32);
    assert.equal(kind === 'overflow' ? r1.overflow : r1.failed, true);
    assert.deepEqual(order1, ['cancel', 'releaseLock'], `W3g upstream-errors readCapped(${kind})`);

    const order2 = [];
    const fakeR2 = {
      async read() {
        if (kind === 'error') throw new Error('read err 2');
        return { done: false, value: new Uint8Array(64) };
      },
      async cancel() { await tick(5); order2.push('cancel'); },
      releaseLock() { order2.push('releaseLock'); },
    };
    const fakeHttpRes = { headers: new Headers(), body: { getReader: () => fakeR2 } };
    if (kind === 'overflow') {
      const r2 = await readCappedRes(fakeHttpRes, 32);
      assert.equal(r2, null);
    } else {
      await assert.rejects(() => readCappedRes(fakeHttpRes, 32), /read err 2/);
    }
    assert.deepEqual(order2, ['cancel', 'releaseLock'], `W3g read-capped.js readCapped(${kind})`);
  }
  ok('W3g readCapped cancel + releaseLock');
}

// ── W4: openai-proxy 流式行缓冲边界 ───────────────────────────────────────────
{
  const makeUp = () => {
    const listeners = {};
    const up = { on(ev, cb) { listeners[ev] = cb; return up; }, stop() {} };
    return { up, listeners };
  };

  // (4a) 跨 chunk 多字节 UTF-8 中文/emoji 无 \uFFFD
  {
    const { up, listeners } = makeUp();
    const res = fakeRes();
    streamOpenAIToAnthropic(up, res, 'test-model', { secrets: [KEY], startedAt: Date.now() });
    const raw = Buffer.from('data: {"choices":[{"index":0,"delta":{"content":"你好🚀世界"}}]}\n\ndata: [DONE]\n\n', 'utf8');
    // 在每个多字节字符中间切断
    const idxZh = raw.indexOf(Buffer.from('好', 'utf8')) + 1;
    const idxEmoji = raw.indexOf(Buffer.from('🚀', 'utf8')) + 2;
    listeners.data(raw.subarray(0, idxZh));
    listeners.data(raw.subarray(idxZh, idxEmoji));
    listeners.data(raw.subarray(idxEmoji));
    listeners.end();
    assert.ok(res.body.includes('你好🚀世界'), 'W4a 跨 chunk UTF-8 完整还原');
    assert.ok(!res.body.includes('\uFFFD'), 'W4a 不得出现替换字符');
    ok('W4a split UTF-8');
  }

  // (4b) skippingLine 复位后立即处理同 chunk 后续行(先发首块建流使 sawData=true)
  {
    const { up, listeners } = makeUp();
    const res = fakeRes();
    streamOpenAIToAnthropic(up, res, 'test-model', { secrets: [KEY], startedAt: Date.now() });
    listeners.data(Buffer.from('data: {"choices":[{"index":0,"delta":{"content":"前"}}]}\n\n'));
    const bigLine = 'data: ' + 'x'.repeat(4 * 1024 * 1024 + 100);
    listeners.data(Buffer.from(bigLine.slice(0, 2 * 1024 * 1024)));
    listeners.data(Buffer.from(bigLine.slice(2 * 1024 * 1024))); // 触发 skippingLine = true
    // 同一 chunk 内包含超长行尾 \n 以及下一条合法数据行
    listeners.data(Buffer.from('tail_of_huge_line\ndata: {"choices":[{"index":0,"delta":{"content":"恢复后"}}]}\n\ndata: [DONE]\n\n'));
    listeners.end();
    assert.ok(res.body.includes('前') && res.body.includes('恢复后'), 'W4b skippingLine 复位后应处理同 chunk 后续行');
    assert.ok(res.body.includes('message_stop'));
    ok('W4b skippingLine reset same chunk');
  }

  // (4c) 单 chunk 多行中途 aborted 立即停扫(不处理后续行)
  {
    const { up, listeners } = makeUp();
    const res = fakeRes();
    streamOpenAIToAnthropic(up, res, 'test-model', { secrets: [KEY], startedAt: Date.now() });
    const multi = [
      'data: {"error":{"message":"stop now"}}',
      'data: {"choices":[{"index":0,"delta":{"content":"SHOULD_NOT_APPEAR"}}]}',
      'data: [DONE]',
    ].join('\n') + '\n';
    listeners.data(Buffer.from(multi));
    listeners.end();
    assert.equal(res.status, 502);
    assert.ok(!res.body.includes('SHOULD_NOT_APPEAR'), 'W4c 中途 aborted 后绝不继续处理同 chunk 后续行');
    ok('W4c aborted mid-chunk stops immediately');
  }

  // (4d) 单块直接超 4 MiB(lineParts 为空): 正确保留 tail 前缀进摘要
  {
    const { up, listeners } = makeUp();
    const res = fakeRes();
    streamOpenAIToAnthropic(up, res, 'test-model', { secrets: [KEY], startedAt: Date.now() });
    const singleHuge = 'SINGLE_HUGE_PREFIX_' + 'z'.repeat(4 * 1024 * 1024 + 512);
    listeners.data(Buffer.from(singleHuge));
    listeners.end();
    assert.equal(res.status, 502);
    const msg = JSON.parse(res.body).error.message;
    assert.ok(msg.startsWith(UNRECOGNIZED_PREFIX + 'SINGLE_HUGE_PREFIX_'), `W4d 应保留 tail 前缀, 实际: ${msg.slice(0, 80)}`);
    ok('W4d single chunk >4MiB keeps tail prefix');
  }
}

// ── W5: upstream-errors 4 阶段流水线 + 零不可见字符 + 零项目内依赖 ──────────────
{
  const ueSrc = fs.readFileSync(path.join(ROOT, 'server/utils/upstream-errors.js'), 'utf8');
  // 零字面不可见字符(C0 除 \t/\n/\r、DEL、C1、零宽、双向控制、BOM、soft-hyphen)
  const forbiddenLitRe = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/;
  const badLit = forbiddenLitRe.exec(ueSrc);
  assert.equal(badLit, null, `W5 upstream-errors.js 不得含字面不可见字符, index=${badLit?.index}`);
  // 零项目内相对 import
  assert.ok(!/^\s*import\b.*['"]\.\.?\//m.test(ueSrc), 'W5 upstream-errors.js 必须保持零项目内依赖');
  // cleanMessageText 本体契约不变
  assert.equal(cleanMessageText('a\u001b[31mb'), 'a[31mb', 'W5 cleanMessageText 本体不动');
  ok('W5 source hygiene & zero deps');

  const parts7 = KEY.match(/.{1,7}/g);
  // (5a) 二次剥离 \u001b[0m 与 %1B[0m
  const jsonEscAnsi = 'prefix ' + parts7.join('\\u001b[0m') + ' suffix';
  const pctEscAnsi = 'prefix ' + parts7.join('%1B[0m') + ' suffix';
  assert.equal(redactSecrets(jsonEscAnsi, [KEY]), 'prefix *** suffix', 'W5a 二次剥离 \\u001b[0m');
  assert.equal(redactSecrets(pctEscAnsi, [KEY]), 'prefix *** suffix', 'W5a 二次剥离 %1B[0m');
  assert.equal(hasSecretInText(jsonEscAnsi, [KEY]), true);
  assert.equal(hasSecretInText(pctEscAnsi, [KEY]), true);
  ok('W5a second-pass ANSI strip');

  // (5b) JSON \b \f \" \\ 映射
  const specialKey = 'sk-a"b\\c12345678';
  const jsonEscSpecial = 'k=' + 'sk-a\\"b\\\\c12345678';
  assert.equal(redactSecrets(jsonEscSpecial, [specialKey]), 'k=***', 'W5b JSON \\" \\\\ 映射');
  const bfSplit = 'k=' + parts7.join('\\b\\f');
  assert.equal(redactSecrets(bfSplit, [KEY]), 'k=***', 'W5b JSON \\b \\f 映射');
  ok('W5b JSON escapes mapping');

  // (5c) HTML 标签拆分与普通比较式不误伤
  const htmlSplit = parts7.map((p) => `<p>${p}</p>`).join('');
  const rHtml = redactSecrets(htmlSplit, [KEY]);
  assert.equal(rHtml, '<p>***</p>', 'W5c HTML 标签拆分命中并替换');
  const normalExpr = 'condition failed: a < b && c > d and x<1>y';
  assert.equal(redactSecrets(normalExpr, [KEY]), normalExpr, 'W5c 普通 < > 表达式绝不误伤');
  ok('W5c HTML tag skip & benign expressions');

  // (5d) 严格 RFC 3629 %XX: 4 字节 emoji、非法 overlong/代理区/超界、%C3%2F 单字节回退保留 %2F
  const emojiKey = 'sk-😀-1234567890';
  const pctEmoji = 'key=' + 'sk-%F0%9F%98%80-1234567890';
  assert.equal(redactSecrets(pctEmoji, [emojiKey]), 'key=***', 'W5d 4 字节 UTF-8 %XX 解码');
  const slashKey = 'sk-part1/part2/9999';
  // %C3%2F 非法起始 %C3 回退保留字面, 后续 %2F 仍正常解码为 /
  const malformedMix = 'err %80 %C0%AF %ED%A0%80 %F4%90%80%80 %C3' + 'sk-part1%2Fpart2%2F9999';
  const rMal = redactSecrets(malformedMix, [slashKey]);
  assert.ok(rMal.includes('%C0%AF') && rMal.includes('***'), `W5d 非法序列容错且不崩: ${rMal}`);
  assert.ok(!rMal.includes('part1%2Fpart2'), 'W5d 非法字节后合法 %2F 正常打码');
  const c3Then2f = 'pre sk-part1%C3%2Fpart2%2F9999 post';
  const rC3 = redactSecrets(c3Then2f, ['part2/9999']);
  assert.ok(rC3.includes('%C3') && rC3.includes('***') && !rC3.includes('part2%2F9999'), `W5d %C3%2F 紧随合法 %2F 识别: ${rC3}`);
  ok('W5d strict RFC 3629 %XX');

  // (5e) 替换边界不劈裂裸 UTF-16 代理对
  const emoji = '\uD83D\uDE00'; // 2 码元代理对
  const halfHiKey = emoji[1] + 'ABCDEFG12345'; // 从低代理起始的凭证
  const rawWithEmoji = 'hi ' + emoji + 'ABCDEFG12345 bye';
  const rSurr = redactSecrets(rawWithEmoji, [halfHiKey]);
  assert.equal(hasLoneSurrogate(rSurr), false, `W5e 不得劈裂代理对: ${JSON.stringify(rSurr)}`);
  assert.equal(rSurr, 'hi *** bye', 'W5e 整个代理对一并替换为 ***');
  const halfLoKey = 'ABCDEFG12345' + emoji[0]; // 以高代理结尾的凭证
  const rawWithEmoji2 = 'hi ABCDEFG12345' + emoji + ' bye';
  const rSurr2 = redactSecrets(rawWithEmoji2, [halfLoKey]);
  assert.equal(hasLoneSurrogate(rSurr2), false, 'W5e 尾边界不得劈裂代理对');
  assert.equal(rSurr2, 'hi *** bye');
  ok('W5e surrogate pair boundary protection');

  // (5f) 超长 >1024 码元凭证窗口封顶 <= 1024
  const hugeKey = Array.from({ length: 3000 }, (_, i) => String.fromCharCode(65 + (i % 26)) + (i % 10)).join('').slice(0, 3000);
  const compiledHuge = compileSecretMatcher([hugeKey]);
  assert.ok(compiledHuge.frags8.length <= 1024, `W5f frags8 应封顶 <=1024, 实际 ${compiledHuge.frags8.length}`);
  assert.ok(compiledHuge.frags12.length <= 1024, `W5f frags12 应封顶 <=1024, 实际 ${compiledHuge.frags12.length}`);
  // 首部 256 与尾部 256 任意 8 字窗均命中
  assert.equal(hasSecretInText('x ' + hugeKey.slice(120, 128) + ' y', compiledHuge), true, 'W5f 首 256 覆盖');
  assert.equal(hasSecretInText('x ' + hugeKey.slice(hugeKey.length - 128, hugeKey.length - 120) + ' y', compiledHuge), true, 'W5f 尾 256 覆盖');
  assert.equal(hasSecretInText('x ' + hugeKey.slice(1000, 1040) + ' y', compiledHuge), true, 'W5f 中段抽样命中');
  ok('W5f >1024 secret window cap');

  // (5g) <8 字短凭证不进阶段 4
  const shortMatcher = compileSecretMatcher(['abcdef']);
  assert.equal(shortMatcher.frags12.length, 0, 'W5g <8 字短凭证 frags12 必须为空');
  assert.equal(redactSecrets('abc def', shortMatcher), 'abc def', 'W5g 短凭证跨空格不误伤');
  assert.equal(redactSecrets('abcdef', shortMatcher), '***', 'W5g 短凭证原文仍打码');
  ok('W5g short secret excluded from stage 4');

  // (5h) stripAnsi 覆盖 7-bit/8-bit CSI、OSC、DCS/APC、2-3 字节 ESC
  const ansiMix = '\u001b[31;1mA\u009b32mB\u001b]0;title\u0007C\u001b]8;;u\u001b\\D\u001bP1$r\u001b\\E\u001b(BF\u001bMG';
  assert.equal(stripAnsi(ansiMix), 'ABCDEFG', 'W5h 全 ECMA-48/C1 stripAnsi');
  ok('W5h stripAnsi full coverage');
}

// ── W6: anthropic-proxy 边界与性能白盒验证 ────────────────────────────────────
{
  // (6a) redactSseBlock 直接单测: 混合块、控制字段行、error: <KEY>、detail/others 外围 ANSI
  const L1 = (s) => Buffer.from(s, 'utf8').toString('latin1');
  const rEventKey = redactSseBlock(L1(`event: ${KEY}`), [KEY]);
  assert.ok(rEventKey && rEventKey.fatal, 'W6a event: <KEY> 必须 fatal');
  const rIdPing = redactSseBlock(L1(`id: ${KEY}\ndata: {"type":"ping"}`), [KEY]);
  assert.ok(rIdPing && rIdPing.fatal, 'W6a id: <KEY> + ping 必须 fatal');
  const rErrLine = redactSseBlock(L1(`error: ${KEY}`), [KEY]);
  assert.ok(rErrLine && rErrLine.fatal, 'W6a error: <KEY> (junk) 必须 fatal');
  const rMix = redactSseBlock(L1(`junk_${KEY}\ndata: {"type":"ping"}`), [KEY]);
  assert.ok(rMix && rMix.fatal && !String(rMix.fatal.data).includes('junk_'), 'W6a 混合块 fatal 且不透出 junk 行');
  const ansiPayload = JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'bad', detail: `\u001b[31m${KEY}\u001b[0m` } });
  const rAnsiDetail = redactSseBlock(L1(`event: error\u001b[0m\ndata: ${ansiPayload}`), [KEY]);
  assert.ok(rAnsiDetail && rAnsiDetail.block, 'W6a 合法 JSON 含 detail 外围 ANSI 改写');
  assert.ok(!rAnsiDetail.block.includes('\u001b'), 'W6a detail 与 others 行外围 ANSI 全清理');
  noWindows(rAnsiDetail.block, KEY, 'W6a detail');
  ok('W6a redactSseBlock rules');

  // 起隔离本地假上游与临时 anthropic-proxy(端口 0)
  let handler = null;
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => handler(req, res));
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  setAnthropicUpstream({ baseURL: `http://127.0.0.1:${upstream.address().port}`, authToken: KEY });
  const proxyPort = await startAnthropicProxy(0);

  const postAn = async (stream = true) => {
    const r = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'placeholder', 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-test', max_tokens: 16, stream, messages: [{ role: 'user', content: 'hi' }] }),
    });
    return { status: r.status, retry: r.headers.get('x-should-retry'), buf: Buffer.from(await r.arrayBuffer()) };
  };

  const START = 'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_w6"}}\n\n';
  const PING = 'event: ping\ndata: {"type":"ping"}\n\n';

  // (6b) 反向切批 \r\n\r\n 恰好横跨 64 KiB 边界不被劈裂
  {
    // 构造: 首事件 + 填充至恰好让 \r\n\r\n 落在 65534..65538 横跨 65536 边界 + 含凭证 error 块
    const padBlock = 'event: ping\r\ndata: {"type":"ping","p":"' + 'a'.repeat(65470) + '"}\r\n\r\n';
    const crossLen = padBlock.length; // ~65518, 再补一个短块让 \r\n\r\n 横跨 65536
    const need = 65536 - (crossLen % 65536);
    const filler = ':' + 'x'.repeat(Math.max(1, need - 2)) + '\r\n\r\n';
    const errBlk = `event: error\r\ndata: {"type":"error","error":{"type":"api_error","message":"cross ${KEY}"}}\r\n\r\n`;
    const full = START + padBlock + filler + errBlk + PING;
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(full);
    };
    const r = await postAn(true);
    const txt = r.buf.toString('utf8');
    assert.equal(r.status, 200);
    noWindows(txt, KEY, 'W6b 跨 64 KiB \\r\\n\\r\\n');
    assert.ok(txt.includes('cross ***') && txt.endsWith(PING), 'W6b 跨 64 KiB 边界打码且尾块完整');
    ok('W6b 64KiB boundary CRLFCRLF intact');
  }

  // (6c) 无 event: 且非正常 "type" 超长块(>1 MiB)直接 fatal
  {
    const badBig = `data: {"type":"custom_unknown","pad":"${'x'.repeat(1100 * 1024)}","k":"${KEY}"}\n\n`;
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(START);
      res.end(badBig);
    };
    const r = await postAn(true);
    const txt = r.buf.toString('utf8');
    assert.equal(r.status, 200);
    assert.ok(txt.includes('event: error'), 'W6c 非白名单超长块必须 fatal');
    noWindows(txt, KEY, 'W6c 非白名单超长块');
    ok('W6c non-whitelist oversized block fatal');
  }

  // (6d) 1 MiB 未闭合合法块分 4096 x 256B 到达: O(n) 耗时 < 500ms(目标 < 50ms)
  {
    const head = 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"';
    const payload = head + 'a'.repeat(1024 * 1024 - head.length - 4) + '"}\n\n';
    const pieces = [];
    for (let i = 0; i < payload.length; i += 256) pieces.push(Buffer.from(payload.slice(i, i + 256), 'utf8'));
    handler = async (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(START);
      for (const p of pieces) res.write(p);
      res.end();
    };
    const t0 = Date.now();
    const r = await postAn(true);
    const ms = Date.now() - t0;
    assert.equal(r.status, 200);
    assert.equal(r.buf.length, Buffer.byteLength(START) + Buffer.byteLength(payload), 'W6d 字节完整');
    assert.ok(ms < 500, `W6d 4096x256B 未闭合块耗时 ${ms}ms 应为 O(n)`);
    ok(`W6d 1MiB unclosed O(n) (${ms}ms)`);
  }

  // (6e) 16 MiB `:\n\n` 夹杂 `: key <KEY>\n\n` 抗退化
  {
    const unit = ':\n\n'.repeat(20000); // 60 KiB
    const secretComment = `: key ${KEY}\n\n`;
    const repeats = Math.floor((16 * 1024 * 1024) / unit.length);
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(START);
      for (let i = 0; i < repeats; i++) {
        res.write(unit);
        if (i === 50 || i === 150) res.write(secretComment);
      }
      res.end(PING);
    };
    const t0 = Date.now();
    const r = await postAn(true);
    const ms = Date.now() - t0;
    assert.equal(r.status, 200);
    assert.ok(ms < 1000, `W6e 16MiB 注释夹杂含凭证注释耗时 ${ms}ms 应 < 1000ms`);
    assert.ok(r.buf.toString('utf8').includes(secretComment), 'W6e 纯注释原字节不变');
    ok(`W6e 16MiB comments (${ms}ms)`);
  }

  // (6f) <16 KiB 仅在 smallBuf 及 >256 KiB 单块 text 的读失败非 SSE 藏 Key 检出
  for (const [label, body] of [
    ['smallBuf <16KiB', `{"error":{"message":"small fail ${KEY}"`],
    ['single >256KiB', '{"pad":"' + 'x'.repeat(300 * 1024) + '","leak":"' + KEY + '"'],
  ]) {
    handler = (req, res) => {
      // 显式写 chunked 再直接 destroy socket 制造读失败(不发终结块)
      res.writeHead(200, { 'content-type': 'application/json', 'transfer-encoding': 'chunked' });
      res.write(body, () => {
        setTimeout(() => req.socket.destroy(), 15);
      });
    };
    const r = await postAn(true);
    assert.equal(r.status, 502, `W6f ${label} 应返回 502`);
    assert.equal(r.retry, 'false', `W6f ${label} 应带 x-should-retry: false`);
    noWindows(r.buf.toString('utf8'), KEY, `W6f ${label}`);
    ok(`W6f ${label}`);
  }

  // (6g) W7 独立安全审计一轮攻击载荷全量回归(致命 1–3、重要 1–2、建议 1–3)
  const parts7 = KEY.match(/.{1,7}/g);
  const spaceSplit = parts7.join(' ');
  const zwSplit = parts7.join('\u200B');
  const nlSplit = parts7.join('\n');

  // 致命 1a: HTML 注释与属性内空格/换行/零宽拆分凭证不得被 3b 吞噬
  {
    const cmtPayload = `<!-- ${spaceSplit} -->`;
    const attrPayload = `<a title="${nlSplit}">x</a>`;
    const attrZwPayload = `<a title="${zwSplit}">x</a>`;
    for (const [lbl, p] of [['HTML 注释空格', cmtPayload], ['HTML 属性换行', attrPayload], ['HTML 属性零宽', attrZwPayload]]) {
      assert.equal(hasSecretInText(p, [KEY]), true, `W7-F1 ${lbl} hasSecretInText`);
      const red = redactSecrets(p, [KEY]);
      assert.ok(red.includes('***'), `W7-F1 ${lbl} 应替换为 ***: ${red}`);
      noWindows(red.replace(/[\s\u200B]/g, ''), KEY, `W7-F1 ${lbl}`);
    }
    // 并行 3b 标签拆分仍然生效
    assert.equal(redactSecrets(parts7.map((x) => `<p>${x}</p>`).join(''), [KEY]), '<p>***</p>', 'W7-F1 3b 标签拆分保留');
    ok('W7-F1 HTML comment/attr & tag parallel');
  }

  // 致命 1b: 批快路径跨块 HTML 注释夹击 (: <!--\n\n + event: error + : -->\n\n)
  {
    const errBlk = `event: error\ndata: {"type":"error","error":{"type":"api_error","message":"${spaceSplit}"}}\n\n`;
    const full = START + ': <!--\n\n' + errBlk + ': -->\n\n' + PING;
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(full);
    };
    const r = await postAn(true);
    const txt = r.buf.toString('utf8');
    assert.equal(r.status, 200);
    assert.ok(txt.includes('"message":"***"'), `W7-F1b 跨块 <!-- 夹击应打码: ${txt}`);
    noWindows(txt.replace(/\s+/g, ''), KEY, 'W7-F1b 跨块 <!--');
    ok('W7-F1b cross-block HTML comment sandwich');
  }

  // 致命 2a: OSC/DCS/SOS/PM/APC 内部藏拆分凭证(原始与转义态)不被剥离吞噬,且 parseJsonRedacted 清掉恶意序列
  {
    const oscSpace = `\u001b]0;${spaceSplit}\u0007`;
    const oscZw = `\u001b]0;${zwSplit}\u0007`;
    const dcsSpace = `\u001bP${spaceSplit}\u001b\\`;
    const c1Osc = `\u009d0;${spaceSplit}\u009c`;
    const jsonEscOsc = `\\u001b]0;${parts7.join('\\u200b')}\\u0007`;
    for (const [lbl, p] of [
      ['OSC 空格', oscSpace], ['OSC 零宽', oscZw], ['DCS 空格', dcsSpace],
      ['8-bit OSC', c1Osc], ['JSON 转义 OSC+零宽', jsonEscOsc],
    ]) {
      assert.equal(hasSecretInText(p, [KEY]), true, `W7-F2 ${lbl} hasSecretInText`);
      const red = redactSecrets(p, [KEY]);
      assert.ok(red.includes('***'), `W7-F2 ${lbl} redactSecrets 命中: ${JSON.stringify(red)}`);
      noWindows(red.replace(/[\s\u200B]/g, ''), KEY, `W7-F2 ${lbl}`);
    }
    // parseJsonRedacted 改写后剥除恶意 OSC/DCS
    const pjr = parseJsonRedacted(JSON.stringify({ detail: `err ${oscSpace}`, dcs: `x ${dcsSpace}` }), [KEY]);
    assert.ok(pjr && pjr.changed, 'W7-F2 parseJsonRedacted 应改写');
    assert.ok(!pjr.value.detail.includes('\u001b') && !pjr.value.dcs.includes('\u001b'), 'W7-F2 parseJsonRedacted 清掉恶意 OSC/DCS');
    noWindows(JSON.stringify(pjr.value).replace(/\s+/g, ''), KEY, 'W7-F2 parseJsonRedacted');
    ok('W7-F2 OSC/DCS payload parallel & stripAnsi');
  }

  // 致命 2b: 64 KiB 批快路径跨块 OSC 夹击 (: \u001b]\n\n + event: error + : \u0007\n\n)
  {
    const errBlk = `event: error\ndata: {"type":"error","error":{"type":"api_error","message":"osc ${spaceSplit}"}}\n\n`;
    const full = START + ': \u001b]\n\n' + errBlk + ': \u0007\n\n' + PING;
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(full);
    };
    const r = await postAn(true);
    const txt = r.buf.toString('utf8');
    assert.equal(r.status, 200);
    assert.ok(txt.includes('"message":"osc ***"'), `W7-F2b 跨块 OSC 夹击应打码: ${txt}`);
    noWindows(txt.replace(/\s+/g, ''), KEY, 'W7-F2b 跨块 OSC');
    ok('W7-F2b cross-block OSC sandwich');
  }

  // 致命 3a: event: ping + 空 data: 超 1 MiB 绕过必须被拒绝
  {
    const bypass1 = `event: ping\ndata: \ndata: ${'a'.repeat(1100 * 1024)} ${KEY}\n\n`;
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(START);
      res.end(bypass1);
    };
    const r = await postAn(true);
    const txt = r.buf.toString('utf8');
    assert.equal(r.status, 200);
    assert.ok(txt.includes('event: error'), 'W7-F3a event: ping + 空 data: 超长块必须 fatal');
    noWindows(txt, KEY, 'W7-F3a');
    ok('W7-F3a empty dataType oversized rejected');
  }

  // 致命 3b: 合法 content_block_delta 进入 oversized 后,128 KiB 之后追加 \nevent: error 或藏凭证均被流式拦截
  for (const [lbl, suffix] of [
    ['1.1MiB 后追加 event: error', `\nevent: error\ndata: {"type":"error","error":{"type":"api_error","message":"${KEY}"}}\n\n`],
    ['1.1MiB 后正文藏凭证', ` ${KEY}"}\n\n`],
  ]) {
    const validHead = 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"';
    const chunk1 = validHead + 'a'.repeat(1100 * 1024);
    handler = async (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(START);
      res.write(chunk1);
      await new Promise((r) => setTimeout(r, 15));
      res.write(suffix);
      res.end();
    };
    const r = await postAn(true);
    const txt = r.buf.toString('utf8');
    assert.equal(r.status, 200);
    assert.ok(txt.includes('event: error'), `W7-F3b ${lbl} 必须触发 fatal SSE error`);
    noWindows(txt, KEY, `W7-F3b ${lbl}`);
  }
  ok('W7-F3b oversized streaming guard');

  // 重要 1: 多行 data: 中间夹 : 注释行或 id:/retry:/event: 行绕过
  {
    const interleavedComment = `event: error\ndata: ${parts7.join('\n: sep\ndata: ')}`;
    const interleavedId = `event: error\ndata: ${parts7.join('\nid: 1\nretry: 10\ndata: ')}`;
    const interleavedEvent = `event: error\ndata: ${parts7.join('\nevent: error\ndata: ')}`;
    for (const [lbl, blk] of [
      ['夹注释行', interleavedComment],
      ['夹 id/retry 行', interleavedId],
      ['夹重复 event 行', interleavedEvent],
    ]) {
      const resBlk = redactSseBlock(L1(blk), [KEY]);
      assert.ok(resBlk && resBlk.fatal, `W7-I1 ${lbl} 必须拦截`);
    }
    // 端到端流式验证
    const full = START + interleavedComment + '\n\n' + PING;
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(full);
    };
    const r = await postAn(true);
    const txt = r.buf.toString('utf8');
    assert.ok(txt.includes('event: error'), 'W7-I1 流式夹行拦截');
    noWindows(txt.replace(/\n: sep\ndata: /g, ''), KEY, 'W7-I1 流式');
    ok('W7-I1 interleaved comment/id/retry/event in multi-data');
  }

  // 重要 2: 8 MiB 纯连续 \n 不触发 findLastSeparatorEnd O(n^2) 阻塞(< 200ms)
  {
    const nls = Buffer.alloc(8 * 1024 * 1024, 0x0a);
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(START);
      res.write(nls);
      res.end(PING);
    };
    const t0 = Date.now();
    const r = await postAn(true);
    const ms = Date.now() - t0;
    assert.equal(r.status, 200);
    assert.equal(r.buf.length, Buffer.byteLength(START) + nls.length + Buffer.byteLength(PING));
    assert.ok(ms < 200, `W7-I2 8 MiB 纯 \\n 耗时 ${ms}ms 应 < 200ms`);
    ok(`W7-I2 8MiB pure newlines O(n) (${ms}ms)`);
  }

  // 建议 1 & 3: 新增不可见字符 0x034F / 0x061C / 0x2061-0x2064 拆分 + streamFromWeb sync cancel throw + 客户端断开作废 timing
  {
    const invSplits = ['\u034F', '\u061C', '\u2061', '\u2062', '\u2063', '\u2064'];
    for (const sep of invSplits) {
      const s = parts7.join(sep);
      assert.equal(hasSecretInText(s, [KEY]), true, `W7-S1 U+${sep.charCodeAt(0).toString(16)}`);
      assert.equal(redactSecrets(s, [KEY]), '***', `W7-S1 redact U+${sep.charCodeAt(0).toString(16)}`);
    }
    // streamFromWeb target.cancel() 同步 throw 不崩、不泄漏 rejection
    const syncThrowWs = {
      cancel() { throw new Error('sync cancel throw'); },
      getReader() {
        return {
          read: () => new Promise(() => {}),
          cancel() { throw new Error('sync reader cancel throw'); },
          releaseLock() {},
        };
      },
    };
    const s = streamFromWeb(syncThrowWs);
    s.stop();
    await new Promise((r) => setTimeout(r, 15));
    // openai-proxy 客户端断开且未 sentStop 时作废 timingEntry
    resetProxyTimingForTest();
    let onCloseCb = null;
    const listeners = {};
    const up = { on(ev, cb) { listeners[ev] = cb; return up; }, stop() {} };
    const res = fakeRes();
    streamOpenAIToAnthropic(up, res, 'test-model', {
      secrets: [KEY],
      startedAt: Date.now(),
      setOnClientClose: (fn) => { onCloseCb = fn; },
    });
    listeners.data(Buffer.from('data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}\n'));
    const mid = extractMsgIdFromSse(res.body);
    assert.ok(mid && onCloseCb);
    onCloseCb();
    assert.equal(claimProxyTiming(mid), null, 'W7-S3 未 sentStop 客户端断开必作废 timingEntry');
    ok('W7-S1/S3 extra invisibles, sync cancel throw, client close abort timing');
  }

  // (6h) W8 独立安全复审二轮攻击载荷与回归(3 致命 + 1 重要 + 2 建议)
  {
    // 致命 1: HTML 注释内嵌标签拆分 + 编码/零宽态 <!-- 跨块夹击
    const commentNestedTag = `<!-- ${parts7.map((p) => `<p>${p}</p>`).join('')} -->`;
    assert.equal(hasSecretInText(commentNestedTag, [KEY]), true, 'W8-F1 注释内嵌 <p> 标签拆分 hasSecretInText');
    const redNested = redactSecrets(commentNestedTag, [KEY]);
    assert.ok(redNested.includes('***'), `W8-F1 注释内嵌标签打码: ${redNested}`);
    noWindows(redNested.replace(/<[^>]*>|\s/g, ''), KEY, 'W8-F1 注释内嵌标签');

    for (const [lbl, openCmt] of [
      ['\\u003c!--', ': \\u003c!--\n\n'],
      ['%3C!--', ': %3C!--\n\n'],
      ['<\\u200b!--', ': <\u200B!--\n\n'],
      ['<\\u0021--', ': <\\u0021--\n\n'],
    ]) {
      const errBlk = `event: error\ndata: {"type":"error","error":{"type":"api_error","message":"${parts7.map((p) => `<p>${p}</p>`).join('')}"}}\n\n`;
      const full = START + openCmt + errBlk + ': -->\n\n' + PING;
      handler = (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(full);
      };
      const r = await postAn(true);
      const txt = r.buf.toString('utf8');
      assert.equal(r.status, 200);
      assert.ok(txt.includes('***'), `W8-F1b 跨块 ${lbl} 夹击应打码: ${txt}`);
      noWindows(txt.replace(/<[^>]*>|\s/g, ''), KEY, `W8-F1b ${lbl}`);
    }
    ok('W8-F1 HTML comment nested tags & escaped cross-block sandwich');

    // 致命 2: 多行 data: 夹未知字段 foo: bar 或无冒号 data 行
    for (const [lbl, mid] of [['foo: bar', 'foo: bar'], ['无冒号 data', 'data']]) {
      const blk = `event: error\ndata: ${parts7.join(`\n${mid}\ndata: `)}`;
      const rBlk = redactSseBlock(L1(blk), [KEY]);
      assert.ok(rBlk && rBlk.fatal, `W8-F2 ${lbl} redactSseBlock 必须拦截`);
      handler = (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(START + blk + '\n\n' + PING);
      };
      const r = await postAn(true);
      const txt = r.buf.toString('utf8');
      assert.ok(txt.includes('event: error'), `W8-F2 流式 ${lbl} 必须拦截`);
      noWindows(txt.replace(new RegExp(`\\n${mid}\\ndata: `, 'g'), ''), KEY, `W8-F2 流式 ${lbl}`);
    }
    ok('W8-F2 multi-line data interleaved unknown field & bare data');

    // 致命 3: 超长块流式守卫拦截 "\u0065rror"、块内多行 data:/:、以及 5000 \u200b 冲刷 4 KiB 滑窗
    const validHead = 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"';
    for (const [lbl, attackTail] of [
      ['\\u0065rror 转义', '","x":{"type":"\\u0065rror","error":{"message":"bad"}}}\n\n'],
      ['块内多行 data: 续行', '"\ndata: {"type":"error","error":{"message":"bad"}}\n\n'],
      ['块内夹 : 注释行', '"\n: sneaky\ndata: ok\n\n'],
      ['5000 \\u200b 冲刷滑窗', parts7.join('\u200B'.repeat(5000)) + '"}\n\n'],
      ['5000 字面 \\\\u200b 冲刷滑窗', parts7.join('\\u200b'.repeat(5000)) + '"}\n\n'],
    ]) {
      const chunk1 = validHead + 'a'.repeat(1100 * 1024);
      handler = async (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(START);
        res.write(chunk1);
        await new Promise((r) => setTimeout(r, 10));
        res.write(attackTail);
        res.end();
      };
      const r = await postAn(true);
      const txt = r.buf.toString('utf8');
      assert.equal(r.status, 200);
      assert.ok(txt.includes('event: error'), `W8-F3 ${lbl} 必须触发 fatal`);
      noWindows(txt.replace(/[\u200B\s]/g, '').replace(/\\u200b/g, ''), KEY, `W8-F3 ${lbl}`);
    }
    ok('W8-F3 oversized unicode error / multi-line / 5000 zwsp flush blocked');

    // 重要 1a: 1.5 MiB 正常超长块 {"index":0,"type":"content_block_delta",...}(含转义 \"type\":\"error\")绝不误杀
    {
      const payload = 'event: content_block_delta\ndata: {"index":0,"type":"content_block_delta","delta":{"type":"text_delta","text":"example {\\"type\\":\\"error\\"} '
        + 'b'.repeat(1500 * 1024) + '"}}\n\n';
      handler = (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(START);
        res.end(payload);
      };
      const r = await postAn(true);
      assert.equal(r.status, 200);
      assert.equal(r.buf.length, Buffer.byteLength(START) + Buffer.byteLength(payload), 'W8-I1a 1.5 MiB 键序重排合法块完整透传不误杀');
      ok('W8-I1a 1.5MiB reordered key normal oversized block allowed');
    }

    // 重要 1b: 小分片流式(16 字节碎片)抗 CPU 放大(< 500ms)
    {
      const head = 'event: content_block_delta\ndata: {"index":0,"type":"content_block_delta","delta":{"type":"text_delta","text":"';
      const bigPrefix = Buffer.from(head + 'c'.repeat(1050 * 1024), 'utf8');
      const fragTail = Buffer.from('你好世界'.repeat(16 * 1024) + '"}}\n\n', 'utf8'); // ~192 KiB 中文切 16B 碎片
      handler = (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(START);
        res.write(bigPrefix);
        for (let i = 0; i < fragTail.length; i += 16) res.write(fragTail.subarray(i, i + 16));
        res.end();
      };
      const t0 = Date.now();
      const r = await postAn(true);
      const ms = Date.now() - t0;
      assert.equal(r.status, 200);
      assert.equal(r.buf.length, Buffer.byteLength(START) + bigPrefix.length + fragTail.length, 'W8-I1b 16B 碎片中文完整无丢字节');
      assert.ok(!r.buf.toString('utf8').includes('\uFFFD'), 'W8-I1b UTF-8 边界对齐无乱码');
      assert.ok(ms < 500, `W8-I1b 16B 碎片流耗时 ${ms}ms 应 < 500ms`);
      ok(`W8-I1b 16B fragment oversized O(n) & UTF-8 safe (${ms}ms)`);
    }

    // 建议 1: readCapped 在 reader.cancel() 同步 throw 时仍释放锁且不抛二次异常
    {
      let released1 = false;
      const syncThrowReader1 = {
        async read() { return { done: false, value: new Uint8Array(64) }; },
        cancel() { throw new Error('sync cancel boom 1'); },
        releaseLock() { released1 = true; },
      };
      const rc1 = await readCappedBody({ getReader: () => syncThrowReader1 }, 16);
      assert.equal(rc1.overflow, true);
      assert.equal(released1, true, 'W8-S1 upstream-errors readCapped 同步 cancel throw 仍 releaseLock');

      let released2 = false;
      const syncThrowReader2 = {
        async read() { return { done: false, value: new Uint8Array(64) }; },
        cancel() { throw new Error('sync cancel boom 2'); },
        releaseLock() { released2 = true; },
      };
      const rc2 = await readCappedRes({ headers: new Headers(), body: { getReader: () => syncThrowReader2 } }, 16);
      assert.equal(rc2, null);
      assert.equal(released2, true, 'W8-S1 read-capped.js readCapped 同步 cancel throw 仍 releaseLock');
      ok('W8-S1 readCapped sync cancel throw guarded');
    }
  }

  // (6i) W9 独立安全复审三轮终审收口回归(4 项收口点)
  {
    // 1) 6 种 <!-- 混淆跨块夹击(均由 < + ! 规则降级逐块慢路径拦截)
    for (const [lbl, openCmt] of [
      ['<!-\\u200B-', ': <!-\u200B-\n\n'],
      ['<!\\u200B--', ': <!\u200B--\n\n'],
      ['<\\u202A!--', ': <\u202A!--\n\n'],
      ['<\\u001b[0m!--', ': <\u001b[0m!--\n\n'],
      ['<\\u0000!--', ': <\u0000!--\n\n'],
      ['<\\\\u200b!--', ': <\\u200b!--\n\n'],
    ]) {
      const errBlk = `event: error\ndata: {"type":"error","error":{"type":"api_error","message":"${parts7.map((p) => `<p>${p}</p>`).join('')}"}}\n\n`;
      handler = (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(START + openCmt + errBlk + ': -->\n\n' + PING);
      };
      const r = await postAn(true);
      const txt = r.buf.toString('utf8');
      assert.equal(r.status, 200);
      assert.ok(txt.includes('***'), `W9-1 跨块 ${lbl} 应打码`);
      noWindows(txt.replace(/<[^>]*>|\s/g, ''), KEY, `W9-1 ${lbl}`);
    }
    ok('W9-1 6 obfuscated HTML comment cross-block sandwiches');

    // 2) 5 种 visCarry 冲刷载荷(2500x"\\b" / 2500x"\\n" / 2000x"%20" / 1500x"\u001b[0m" / 400x"<span></span>")
    const validHead = 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"';
    for (const [lbl, filler] of [
      ['2500x \\\\b', '\\b'.repeat(2500)],
      ['2500x \\\\n', '\\n'.repeat(2500)],
      ['2000x %20', '%20'.repeat(2000)],
      ['1500x ANSI', '\u001b[0m'.repeat(1500)],
      ['400x <span></span>', '<span></span>'.repeat(400)],
    ]) {
      const chunk1 = validHead + 'a'.repeat(1100 * 1024);
      const attack = parts7.join(filler) + '"}}\n\n';
      handler = async (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(START);
        res.write(chunk1);
        await new Promise((r) => setTimeout(r, 10));
        // 故意切在转义/标签中间验证 rawTail 衔接
        const mid = Math.floor(attack.length / 2);
        res.write(attack.slice(0, mid));
        res.write(attack.slice(mid));
        res.end();
      };
      const r = await postAn(true);
      const txt = r.buf.toString('utf8');
      assert.equal(r.status, 200);
      assert.ok(txt.includes('event: error'), `W9-2 ${lbl} 必须触发 fatal`);
      noWindows(txt.replace(/[\s\u001b\[\]0m<>\/span%20\\bn]/g, ''), KEY, `W9-2 ${lbl}`);
    }
    ok('W9-2 5 visCarry flush payloads blocked');

    // 3) 前 124 KiB 内多行 data: 必须被 canPassOversizedBlock 拒绝
    {
      const multiDataHead = 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n'
        + 'data: ' + 'x'.repeat(1100 * 1024) + '\n\n';
      handler = (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(START);
        res.end(multiDataHead);
      };
      const r = await postAn(true);
      const txt = r.buf.toString('utf8');
      assert.equal(r.status, 200);
      assert.ok(txt.includes('event: error'), 'W9-3 前 124 KiB 内多行 data: 超长块必须 fatal');
      ok('W9-3 multi-line data inside first 124KiB rejected');
    }

    // 4) read-capped.js:16 content-length 预检分支: cancel() 同步 throw 与返回 undefined 均安全返回 null
    {
      const h = new Headers({ 'content-length': '2000000' });
      const rThrow = await readCappedRes({ headers: h, body: { cancel() { throw new Error('precheck sync throw'); } } }, 1000);
      assert.equal(rThrow, null, 'W9-4 precheck sync cancel throw returns null');
      const rUndef = await readCappedRes({ headers: h, body: { cancel() { return undefined; } } }, 1000);
      assert.equal(rUndef, null, 'W9-4 precheck cancel returning undefined returns null');
      ok('W9-4 read-capped precheck sync cancel throw & undefined');
    }
  }

  // (6j) W10 独立安全复审四轮终审收口回归(致命 F1 + 重要 I1)
  {
    const validHead = 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"';

    // F1-1: 256 字节外追加未转义 ,"error":{...} 与 ,"\u0065rror":{...} 拦截(同时验证正常转义 \"error\": 不误杀)
    for (const [lbl, tail] of [
      ['256B 外追加 ,"error":', '"},"error":{"message":"smuggled"}}\n\n'],
      ['256B 外追加 ,"\\u0065rror":', '"},"\\u0065rror":{"message":"smuggled"}}\n\n'],
    ]) {
      const payload = validHead + 'a'.repeat(1100 * 1024) + tail;
      handler = (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(START);
        res.end(payload);
      };
      const r = await postAn(true);
      assert.equal(r.status, 200);
      assert.ok(r.buf.toString('utf8').includes('event: error'), `W10-F1a ${lbl} 必须触发 fatal`);
    }
    // 正常转义 \"error\": 在 1.2 MiB 回复文本内绝不误杀
    {
      const benign = validHead + 'a'.repeat(1100 * 1024) + ' example {\\"error\\":\\"none\\"} "}}\n\n';
      handler = (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(START);
        res.end(benign);
      };
      const r = await postAn(true);
      assert.equal(r.status, 200);
      assert.equal(r.buf.length, Buffer.byteLength(START) + Buffer.byteLength(benign), 'W10-F1a 转义 \\"error\\": 绝不误杀');
    }
    ok('W10-F1a tail unescaped "error": blocked & escaped allowed');

    // F1-2 & F1-3: 跨片 4 KiB 未闭合 OSC 冲刷、跨片 >16B HTML 标签冲刷、硬切边界 \u001b[0m 劈裂、<!-- parts --> + 2500x"\\b"
    const p0 = KEY.slice(0, 7);
    const p1 = KEY.slice(7, 14);
    const p2 = KEY.slice(14);
    const f1Cases = [
      [
        '跨片 4 KiB 未闭合 OSC 冲刷',
        [p0 + '\u001b]0;' + 'z'.repeat(2500), 'z'.repeat(2500) + '\u0007' + p1 + p2 + '"}}\n\n'],
      ],
      [
        '跨片 >16B HTML 标签冲刷',
        [
          p0 + '<span data-x="012345678901234567890123456789',
          '0123456789"></span>'.repeat(1) + '<span data-y="abcdefghij0123456789"></span>'.repeat(200) + p1 + p2 + '"}}\n\n',
        ],
      ],
      [
        '硬切边界 \\u001b[0m 劈裂',
        [p0 + '\u001b[0m'.repeat(1200) + '\u001b[', '0m' + '\u001b[0m'.repeat(400) + p1 + p2 + '"}}\n\n'],
      ],
      [
        '<!-- parts --> + 2500x"\\\\b" 双轨保留注释载荷',
        [`<!-- ${p0} -->` + '\\b'.repeat(2500) + `<!-- ${p1} -->` + '\\b'.repeat(2500) + `<!-- ${p2} -->` + '"}}\n\n'],
      ],
    ];
    for (const [lbl, extraChunks] of f1Cases) {
      const chunk1 = validHead + 'a'.repeat(1100 * 1024);
      handler = async (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(START);
        res.write(chunk1);
        for (const c of extraChunks) {
          await new Promise((r) => setTimeout(r, 10));
          res.write(c);
        }
        res.end();
      };
      const r = await postAn(true);
      const txt = r.buf.toString('utf8');
      assert.equal(r.status, 200);
      assert.ok(txt.includes('event: error'), `W10-F1b ${lbl} 必须触发 fatal`);
      noWindows(txt.replace(/[\s\u001b\[\]0m\u0007<>\/\-!a-zA-Z0-9="\\]+/g, ''), KEY, `W10-F1b ${lbl}`);
    }
    ok('W10-F1b cross-chunk OSC / >16B HTML / CSI split / comment+\\b blocked');

    // I1: bufferedHasSecret 在 256 KiB 边界插入 2500x"\\b" 隔断前后 7 字凭证(读失败非 SSE + 超 16 MiB JSON)
    {
      const pad256 = 'x'.repeat(256 * 1024 - 16);
      const body256 = '{"pad":"' + pad256 + p0 + '\\b'.repeat(2500) + p1 + p2 + '"';
      handler = (req, res) => {
        res.writeHead(200, { 'content-type': 'application/json', 'transfer-encoding': 'chunked' });
        res.write(body256, () => setTimeout(() => req.socket.destroy(), 15));
      };
      const r = await postAn(true);
      assert.equal(r.status, 502, 'W10-I1 256 KiB 边界 2500x"\\b" 隔断凭证必须拦截返回 502');
      assert.equal(r.retry, 'false');
      noWindows(r.buf.toString('utf8').replace(/\\b/g, ''), KEY, 'W10-I1');
      ok('W10-I1 bufferedHasSecret 256KiB boundary 2500x\\b blocked');
    }
  }

  // (6k) W11 五轮安全审计终审收口回归(致命 1/2 + 重要 1 + 建议 1/2/3)
  {
    const validHead = 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"';
    const p0 = KEY.slice(0, 7);
    const p1 = KEY.slice(7, 14);
    const p2 = KEY.slice(14);

    // 致命 1: 未闭合 DCS (\u001bP + 300B) 致盲轨 A + 短 HTML 注释 / 闭合 OSC 冲刷轨 C → 轨 B 捕获(oversized & 分片 bufferedHasSecret)
    const unclosedDcs = '\u001bP' + 'q'.repeat(300);
    const shortCmtFlood = ('<!-- ' + 'z'.repeat(200) + ' -->').repeat(24);
    const shortOscFlood = ('\u001b]0;' + 'z'.repeat(200) + '\u0007').repeat(24);
    for (const [lbl, flood] of [['短 HTML 注释冲刷', shortCmtFlood], ['短闭合 OSC 冲刷', shortOscFlood]]) {
      // (a) oversized 路径
      const chunk1 = validHead + 'a'.repeat(1100 * 1024) + unclosedDcs;
      const chunk2 = p0 + flood + p1 + flood + p2 + '"}}\n\n';
      handler = async (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(START);
        res.write(chunk1);
        await new Promise((r) => setTimeout(r, 10));
        res.write(chunk2);
        res.end();
      };
      const rOver = await postAn(true);
      assert.equal(rOver.status, 200);
      assert.ok(rOver.buf.toString('utf8').includes('event: error'), `W11-F1 oversized ${lbl} 必须触发 fatal`);
      noWindows(rOver.buf.toString('utf8').replace(/[^a-zA-Z0-9+/_=-]/g, ''), KEY, `W11-F1 oversized ${lbl}`);

      // (b) 50 KiB 分片 bufferedHasSecret 路径(读失败非 SSE)
      const bufBody = '{"pad":"' + 'x'.repeat(20 * 1024) + unclosedDcs + 'y'.repeat(40 * 1024) + p0 + flood + p1 + flood + p2 + '"';
      handler = (req, res) => {
        res.writeHead(200, { 'content-type': 'application/json', 'transfer-encoding': 'chunked' });
        let off = 0;
        const pump = () => {
          if (off >= bufBody.length) { setTimeout(() => req.socket.destroy(), 15); return; }
          res.write(bufBody.slice(off, off + 50 * 1024), () => { off += 50 * 1024; setImmediate(pump); });
        };
        pump();
      };
      const rBuf = await postAn(true);
      assert.equal(rBuf.status, 502, `W11-F1 buffered ${lbl} 必须拦截返回 502`);
      assert.equal(rBuf.retry, 'false');
      noWindows(rBuf.buf.toString('utf8').replace(/[^a-zA-Z0-9+/_=-]/g, ''), KEY, `W11-F1 buffered ${lbl}`);
    }
    ok('W11-F1 unclosed DCS + short comment/OSC flood blocked in oversized & buffered');

    // 致命 2: <!-- <x> + 'z'.repeat(190) 跨片 --> (x22) 与 \u003cspan data-x=" + 'z'.repeat(200) 跨片 "></span> (x22)
    for (const [lbl, openFrag, closeFrag] of [
      ['<!-- <x> 跨片 -->', '<!-- <x>' + 'z'.repeat(190), '-->'],
      ['\\u003cspan 跨片 "></span>', '\\u003cspan data-x="' + 'z'.repeat(200), '"></span>'],
      ['%3Cspan 跨片 "></span>', '%3Cspan data-x="' + 'z'.repeat(200), '"></span>'],
    ]) {
      const chunk1 = validHead + 'a'.repeat(1100 * 1024) + p0 + openFrag;
      const midChunks = [];
      for (let i = 0; i < 21; i++) midChunks.push(closeFrag + openFrag);
      midChunks.push(closeFrag + p1 + p2 + '"}}\n\n');
      handler = async (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(START);
        res.write(chunk1);
        for (const mc of midChunks) {
          await new Promise((r) => setTimeout(r, 2));
          res.write(mc);
        }
        res.end();
      };
      const r = await postAn(true);
      assert.equal(r.status, 200);
      assert.ok(r.buf.toString('utf8').includes('event: error'), `W11-F2 ${lbl} 必须触发 fatal`);
    }
    ok('W11-F2 cross-chunk <!-- <x> and escaped \\u003c/%3C tags blocked');

    // 重要 1 & 建议 3: 128 KiB 边界单块/跨片 4200 空格 JSON 空白冲刷 hasErrorField 拦截 + 1.2 MiB 字面 \\u0022error\\u0022: 不误杀
    for (const [lbl, chunksArr] of [
      ['单块 128KiB 边界 "type" + 4200 空格 :"error"', [validHead + 'a'.repeat(128 * 1024 - 16) + '","type"' + ' '.repeat(4200) + ':"error","pad":"' + 'b'.repeat(1024 * 1024) + '"}\n\n']],
      ['跨片 "error" + 4200 空格 :{...}', [validHead + 'a'.repeat(1100 * 1024) + '"},"error"' + ' '.repeat(2100), ' '.repeat(2100) + ':{"message":"smuggled"}}\n\n']],
    ]) {
      handler = async (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(START);
        for (const c of chunksArr) {
          res.write(c);
          await new Promise((r) => setTimeout(r, 5));
        }
        res.end();
      };
      const r = await postAn(true);
      assert.equal(r.status, 200);
      assert.ok(r.buf.toString('utf8').includes('event: error'), `W11-I1 ${lbl} 必须触发 fatal`);
    }
    // 1.2 MiB 正常对话含转义 \"error\": 与字面 \\u0022error\\u0022: 绝不误杀
    {
      const benign = validHead + 'a'.repeat(1100 * 1024)
        + ' literal \\\\u0022error\\\\u0022: and escaped {\\"error\\":\\"ok\\"} "}}\n\n';
      handler = (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(START);
        res.end(benign);
      };
      const r = await postAn(true);
      assert.equal(r.status, 200);
      assert.equal(r.buf.length, Buffer.byteLength(START) + Buffer.byteLength(benign), 'W11-S3 字面 \\\\u0022error\\\\u0022: 绝不误杀');
    }
    ok('W11-I1/S3 4200-space JSON error smuggling blocked & literal \\\\u0022error\\\\u0022 allowed');

    // 建议 1 & 2: oversized EOF 尾部凭证拦截、转义态长参数 CSI 跨片、半截 ST \u001b\ 跨片
    {
      // (a) oversized EOF 尾部凭证(无 \n\n 直接 EOF)
      const chunk1 = validHead + 'a'.repeat(1100 * 1024) + p0;
      const chunk2 = '<span data-k="' + p1 + p2; // 留在 rawTail 至 EOF 由 flushVisibleWindow 捕获
      handler = async (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(START);
        res.write(chunk1);
        await new Promise((r) => setTimeout(r, 10));
        res.end(chunk2);
      };
      const rEof = await postAn(true);
      assert.equal(rEof.status, 200);
      assert.ok(rEof.buf.toString('utf8').includes('event: error'), 'W11-S1 oversized EOF 尾部凭证必须拦截');

      // (b) 转义态长参数 \u001b[0;31;42;1;4m 跨片 + 半截 ST \u001b\ 跨片
      const csiChunk1 = validHead + 'a'.repeat(1100 * 1024) + p0 + '\\u001b[0;31;42;1;'.repeat(1) + '4';
      const csiChunk2 = 'm' + '\\u001bP' + 'z'.repeat(200) + '\\u001b\\';
      const csiChunk3 = '\\' + p1 + p2 + '"}}\n\n';
      handler = async (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(START);
        res.write(csiChunk1);
        await new Promise((r) => setTimeout(r, 5));
        res.write(csiChunk2);
        await new Promise((r) => setTimeout(r, 5));
        res.end(csiChunk3);
      };
      const rEsc = await postAn(true);
      assert.equal(rEsc.status, 200);
      assert.ok(rEsc.buf.toString('utf8').includes('event: error'), 'W11-S2 转义态长参数 CSI 与半截 ST 跨片必须拦截');
    }
    ok('W11-S1/S2 oversized EOF flush & escaped long CSI / half-ST cross-chunk');
  }

  // (6l) W12 六轮安全审计终审收口回归(致命 1 拆分 OSC/DCS 状态轨 + 致命 2 同源归一化保坐标切点 + 建议 1/2/3)
  {
    const validHead = 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"';
    const p0 = KEY.slice(0, 7);
    const p1 = KEY.slice(7, 14);
    const p2 = KEY.slice(14, 21);
    const p3 = KEY.slice(21);

    // 致命 1: 未闭合 DCS (\u001bP + 300B) 锁死 mode:'all' 轨 + 后续跨片 >4096B OSC 冲刷轨 B/C → 独立 OSC 轨捕获(oversized & buffered)
    {
      const unclosedDcs = '\u001bP' + 'q'.repeat(300);
      const oscFill = '\u001b]0;' + 'z'.repeat(4200);
      // (a) oversized 路径
      const chunksOver = [
        validHead + 'a'.repeat(1100 * 1024) + unclosedDcs,
        '\u0007' + p0 + oscFill,
        '\u0007' + p1 + oscFill,
        '\u0007' + p2 + oscFill,
        '\u0007' + p3 + '"}}\n\n',
      ];
      handler = async (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(START);
        for (const c of chunksOver) {
          res.write(c);
          await new Promise((r) => setTimeout(r, 4));
        }
        res.end();
      };
      const rOver = await postAn(true);
      assert.equal(rOver.status, 200);
      assert.ok(rOver.buf.toString('utf8').includes('event: error'), 'W12-F1 oversized 未闭合 DCS + 跨片 >4096B OSC 必须拦截');
      noWindows(rOver.buf.toString('utf8').replace(/[^a-zA-Z0-9+/_=-]/g, ''), KEY, 'W12-F1 oversized');

      // (b) 分片 bufferedHasSecret 路径
      const bufPieces = [
        '{"pad":"' + 'x'.repeat(20 * 1024) + unclosedDcs,
        'y'.repeat(40 * 1024) + '\u0007' + p0 + oscFill,
        '\u0007' + p1 + oscFill,
        '\u0007' + p2 + oscFill,
        '\u0007' + p3 + '"',
      ];
      handler = (req, res) => {
        res.writeHead(200, { 'content-type': 'application/json', 'transfer-encoding': 'chunked' });
        let idx = 0;
        const pump = () => {
          if (idx >= bufPieces.length) { setTimeout(() => req.socket.destroy(), 15); return; }
          res.write(bufPieces[idx++], () => setImmediate(pump));
        };
        pump();
      };
      const rBuf = await postAn(true);
      assert.equal(rBuf.status, 502, 'W12-F1 buffered 未闭合 DCS + 跨片 >4096B OSC 必须拦截返回 502');
      assert.equal(rBuf.retry, 'false');
      noWindows(rBuf.buf.toString('utf8').replace(/[^a-zA-Z0-9+/_=-]/g, ''), KEY, 'W12-F1 buffered');
    }
    ok('W12-F1 isolated OSC/DCS tracks block unclosed DCS + >4096B OSC');

    // 致命 2a: 编码/零宽混排未闭合 HTML 注释(无需 DCS)22 片冲刷
    for (const [lbl, openMix] of [
      ['<\\u0021-- <x>', '<\\u0021-- <x>' + 'z'.repeat(190)],
      ['<\\u200b!-- <x>', '<\u200B!-- <x>' + 'z'.repeat(190)],
      ['<!%2d- <x>', '<!%2d- <x>' + 'z'.repeat(190)],
      ['\\u003c\\u200b!-- <x>', '\\u003c\\u200b!-- <x>' + 'z'.repeat(190)],
    ]) {
      const spanPad = '<span></span>'.repeat(300);
      const chunk1 = validHead + 'a'.repeat(1100 * 1024) + p0 + spanPad + openMix;
      const mid = [];
      for (let i = 0; i < 21; i++) mid.push('-->' + spanPad + openMix);
      mid.push('-->' + p1 + p2 + p3 + '"}}\n\n');
      handler = async (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(START);
        res.write(chunk1);
        for (const m of mid) {
          await new Promise((r) => setTimeout(r, 2));
          res.write(m);
        }
        res.end();
      };
      const r = await postAn(true);
      assert.equal(r.status, 200);
      assert.ok(r.buf.toString('utf8').includes('event: error'), `W12-F2a ${lbl} 必须触发 fatal`);
    }
    ok('W12-F2a normalized tail split blocks mixed encoded/zwsp comments');

    // 致命 2b: 未闭合 DCS + 转义态 8-bit OSC (\u009d0; / %C2%9D0;) 跨片 \u0007
    for (const [lbl, osc8] of [
      ['\\u009d0;', '\\u009d0;' + 'z'.repeat(200)],
      ['%C2%9D0;', '%C2%9D0;' + 'z'.repeat(200)],
    ]) {
      const unclosedDcs = '\u001bP' + 'q'.repeat(300);
      const chunk1 = validHead + 'a'.repeat(1100 * 1024) + unclosedDcs + p0 + osc8;
      const mid = [];
      for (let i = 0; i < 21; i++) mid.push('\u0007' + osc8);
      mid.push('\u0007' + p1 + p2 + p3 + '"}}\n\n');
      handler = async (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(START);
        res.write(chunk1);
        for (const m of mid) {
          await new Promise((r) => setTimeout(r, 2));
          res.write(m);
        }
        res.end();
      };
      const r = await postAn(true);
      assert.equal(r.status, 200);
      assert.ok(r.buf.toString('utf8').includes('event: error'), `W12-F2b ${lbl} 必须触发 fatal`);
    }
    ok('W12-F2b escaped 8-bit C1 OSC cross-chunk blocked');

    // 建议 1 & 2: 前 200B 未闭合 \u001bP + 末尾半截 ST \u001b\、%1B%5B 双编码 CSI、以及 oversized EOF 先检后写不泄明文
    {
      const c1 = validHead + 'a'.repeat(1100 * 1024) + p0 + '\\u001bP' + 'z'.repeat(180) + '\\u001b\\';
      const c2 = '\\' + '%1B%5B0;31;42;1;4';
      const c3 = 'm' + p1 + p2 + p3 + '"}}\n\n';
      handler = async (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(START);
        res.write(c1);
        await new Promise((r) => setTimeout(r, 4));
        res.write(c2);
        await new Promise((r) => setTimeout(r, 4));
        res.end(c3);
      };
      const r = await postAn(true);
      assert.equal(r.status, 200);
      assert.ok(r.buf.toString('utf8').includes('event: error'), 'W12-S1 前 200B 未闭合 DCS + 半截 ST + %1B%5B 必须拦截');

      // 建议 2: oversized EOF 末尾完整凭证明文(先检后写, 响应体不得出现明文凭证尾部!)
      const eofC1 = validHead + 'a'.repeat(1100 * 1024);
      const eofC2 = ' tail_secret_' + KEY; // <=4 KiB 留在 oversizedPendingParts 直到 EOF
      handler = async (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(START);
        res.write(eofC1);
        await new Promise((r) => setTimeout(r, 10));
        res.end(eofC2);
      };
      const rEof = await postAn(true);
      const txtEof = rEof.buf.toString('utf8');
      assert.equal(rEof.status, 200);
      assert.ok(txtEof.includes('event: error'), 'W12-S2 oversized EOF 先检后写触发 fatal');
      noWindows(txtEof, KEY, 'W12-S2 oversized EOF 绝不先写出明文凭证');
    }
    ok('W12-S1/S2 earliest unclosed DCS+half-ST, %1B%5B, and EOF check-before-write');
  }

  // (6m) W13 七轮安全审计数学封闭回归(4 致命 + 2 建议)
  {
    const validHead = 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"';
    const p0 = KEY.slice(0, 7);
    const p1 = KEY.slice(7, 14);
    const p2 = KEY.slice(14, 21);
    const p3 = KEY.slice(21);

    // 致命 1: 64 KiB '\u001bP'.repeat(32768) (mode:'osc') 与 '\u001b]'.repeat(32768) (mode:'dcs') 严格 O(n) < 50ms
    {
      const dcsFlood = '\u001bP'.repeat(32768);
      const t0 = Date.now();
      normalizeVisibleForScan(dcsFlood, false, { inEscString: 0, mode: 'osc', htmlPending: '' });
      const ms1 = Date.now() - t0;
      assert.ok(ms1 < 50, `W13-F1 64KiB \\u001bP (mode:osc) 耗时 ${ms1}ms 应 < 50ms`);

      const oscFlood = '\u001b]'.repeat(32768);
      const t1 = Date.now();
      normalizeVisibleForScan(oscFlood, false, { inEscString: 0, mode: 'dcs', htmlPending: '' });
      const ms2 = Date.now() - t1;
      assert.ok(ms2 < 50, `W13-F1 64KiB \\u001b] (mode:dcs) 耗时 ${ms2}ms 应 < 50ms`);
      ok(`W13-F1 stripAnsiWithEscState memoized O(n) (${ms1}ms / ${ms2}ms)`);
    }

    // 致命 2: 跨片 >4096B CSI 与 nF ESC 分别在 oversized 与分片 bufferedHasSecret 拦截打码
    for (const [lbl, openSeq, closeSeq] of [
      ['跨片 >4096B CSI', '\u001b[' + '0'.repeat(4100), '0'.repeat(4200) + 'm'],
      ['跨片 >4096B nF ESC', '\u001b' + '!'.repeat(4100), '!'.repeat(4200) + 'B'],
    ]) {
      // (a) oversized 路径
      const overPieces = [
        validHead + 'a'.repeat(1100 * 1024) + p0 + openSeq,
        closeSeq + p1 + openSeq,
        closeSeq + p2 + openSeq,
        closeSeq + p3 + '"}}\n\n',
      ];
      handler = async (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(START);
        for (const c of overPieces) {
          res.write(c);
          await new Promise((r) => setTimeout(r, 4));
        }
        res.end();
      };
      const rOver = await postAn(true);
      assert.equal(rOver.status, 200);
      assert.ok(rOver.buf.toString('utf8').includes('event: error'), `W13-F2 oversized ${lbl} 必须拦截`);
      noWindows(rOver.buf.toString('utf8').replace(/[^a-zA-Z0-9+/_=-]/g, ''), KEY, `W13-F2 oversized ${lbl}`);

      // (b) 分片 bufferedHasSecret 路径
      const bufPieces = [
        '{"pad":"' + 'x'.repeat(20 * 1024) + p0 + openSeq,
        closeSeq + p1 + openSeq,
        closeSeq + p2 + openSeq,
        closeSeq + p3 + '"',
      ];
      handler = (req, res) => {
        res.writeHead(200, { 'content-type': 'application/json', 'transfer-encoding': 'chunked' });
        let idx = 0;
        const pump = () => {
          if (idx >= bufPieces.length) { setTimeout(() => req.socket.destroy(), 15); return; }
          res.write(bufPieces[idx++], () => setImmediate(pump));
        };
        pump();
      };
      const rBuf = await postAn(true);
      assert.equal(rBuf.status, 502, `W13-F2 buffered ${lbl} 必须拦截返回 502`);
      assert.equal(rBuf.retry, 'false');
    }
    ok('W13-F2 cross-chunk >4096B CSI & nF ESC blocked');

    // 致命 3: findNormalizedTailSplit 截除残缺尾部后再检测, \u001b\u005 与 \u001b%5 精确退回 \u001b 之前
    {
      const s1 = 'x'.repeat(300) + '\\u001b\\u005';
      assert.equal(findNormalizedTailSplit(s1, 256), 300, 'W13-F3 \\u001b\\u005 应退回至 \\u001b 之前');
      const s2 = 'x'.repeat(300) + '\\u001b%5';
      assert.equal(findNormalizedTailSplit(s2, 256), 300, 'W13-F3 \\u001b%5 应退回至 \\u001b 之前');

      for (const [lbl, headEsc, tailEsc] of [
        ['\\u001b\\u005 + d0;', '\\u001b\\u005', 'd0;' + 'z'.repeat(4200)],
        ['\\u001b%5 + D0;', '\\u001b%5', 'D0;' + 'z'.repeat(4200)],
      ]) {
        const pieces = [
          validHead + 'a'.repeat(1100 * 1024) + p0 + headEsc,
          tailEsc + '\u0007' + p1 + headEsc,
          tailEsc + '\u0007' + p2 + headEsc,
          tailEsc + '\u0007' + p3 + '"}}\n\n',
        ];
        handler = async (_req, res) => {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(START);
          for (const c of pieces) {
            res.write(c);
            await new Promise((r) => setTimeout(r, 4));
          }
          res.end();
        };
        const r = await postAn(true);
        assert.equal(r.status, 200);
        assert.ok(r.buf.toString('utf8').includes('event: error'), `W13-F3 ${lbl} 必须触发 fatal`);
      }
      ok('W13-F3 incomplete raw tail trimmed before ANSI check');
    }

    // 致命 4: 膨胀零宽/ANSI 跨片未闭合 HTML 注释/标签(22 片) + 末尾残余 htmlPending 含明文不漏检
    for (const [lbl, openFrag, closeFrag] of [
      ['<!-- + 700x\\\\u200b + 190B', '<!-- ' + '\\u200b'.repeat(700) + 'z'.repeat(190), '-->'],
      ['<span + 1050x\\u001b[0m + 190B', '<span data-x="' + '\u001b[0m'.repeat(1050) + 'z'.repeat(190), '"></span>'],
    ]) {
      const chunk1 = validHead + 'a'.repeat(1100 * 1024) + p0 + openFrag;
      const mid = [];
      for (let i = 0; i < 21; i++) mid.push(closeFrag + openFrag);
      mid.push(closeFrag + p1 + p2 + p3 + '"}}\n\n');
      handler = async (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(START);
        res.write(chunk1);
        for (const m of mid) {
          await new Promise((r) => setTimeout(r, 2));
          res.write(m);
        }
        res.end();
      };
      const r = await postAn(true);
      assert.equal(r.status, 200);
      assert.ok(r.buf.toString('utf8').includes('event: error'), `W13-F4 ${lbl} 必须触发 fatal`);
    }
    // 末尾残余 htmlPending 含明文凭证在 EOF 不漏检
    {
      const chunk1 = validHead + 'a'.repeat(1100 * 1024);
      const chunk2 = '<span data-x="' + '\\u200b'.repeat(100) + KEY; // 进入 htmlPending 且无闭合 > 直接 EOF
      handler = async (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(START);
        res.write(chunk1);
        await new Promise((r) => setTimeout(r, 8));
        res.end(chunk2);
      };
      const r = await postAn(true);
      const txt = r.buf.toString('utf8');
      assert.equal(r.status, 200);
      assert.ok(txt.includes('event: error'), 'W13-F4 末尾残余 htmlPending 含明文凭证必须拦截');
      noWindows(txt, KEY, 'W13-F4 末尾 htmlPending 不泄明文');
    }
    ok('W13-F4 normalized htmlPending (<256) defeats inflated zero-width/ANSI comments & tags');
  }

  // (6n) W14 八轮安全审计精准边界回归(全段 <=7 字节切分, 覆盖致命 1/2/3)
  {
    const validHead = 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"';
    const segs7 = KEY.match(/.{1,7}/g); // 全部 <=7 字节, 任何单片不自命中 8 字窗口

    // 致命 1: 片 1 未闭合 OSC + 片 2 未闭合 DCS 双锁 A1/A2/A3 后, 段间插跨片 >4096B CSI 与 23 片膨胀零宽注释 → mode:'none' 轨 B 捕获
    {
      const unclosedOsc = '\u001b]0;' + 'o'.repeat(300);
      const unclosedDcs = '\u001bP' + 'd'.repeat(300);
      // (a) 双锁 + 跨片 >4096B CSI
      const csiChunks = [
        validHead + 'a'.repeat(1100 * 1024) + unclosedOsc,
        unclosedDcs + segs7[0] + '\u001b[' + '0'.repeat(4100),
      ];
      for (let i = 1; i < segs7.length - 1; i++) {
        csiChunks.push('0'.repeat(4200) + 'm' + segs7[i] + '\u001b[' + '0'.repeat(4100));
      }
      csiChunks.push('0'.repeat(4200) + 'm' + segs7[segs7.length - 1] + '"}}\n\n');
      handler = async (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(START);
        for (const c of csiChunks) { res.write(c); await new Promise((r) => setTimeout(r, 3)); }
        res.end();
      };
      const rCsi = await postAn(true);
      assert.equal(rCsi.status, 200);
      assert.ok(rCsi.buf.toString('utf8').includes('event: error'), 'W14-F1a 双锁 + 跨片 >4096B CSI 必须触发 fatal');

      // (b) 双锁 + 23 片膨胀零宽注释
      const openInflated = '<!-- ' + '\\u200b'.repeat(700) + 'z'.repeat(190);
      const cmtChunks = [
        validHead + 'a'.repeat(1100 * 1024) + unclosedOsc,
        unclosedDcs + segs7[0] + openInflated,
      ];
      for (let i = 0; i < 22; i++) cmtChunks.push('-->' + openInflated);
      cmtChunks.push('-->' + segs7[1] + openInflated);
      for (let i = 0; i < 22; i++) cmtChunks.push('-->' + openInflated);
      cmtChunks.push('-->' + segs7[2] + '"}}\n\n');
      handler = async (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(START);
        for (const c of cmtChunks) { res.write(c); await new Promise((r) => setTimeout(r, 2)); }
        res.end();
      };
      const rCmt = await postAn(true);
      assert.equal(rCmt.status, 200);
      assert.ok(rCmt.buf.toString('utf8').includes('event: error'), 'W14-F1b 双锁 + 23 片膨胀零宽注释必须触发 fatal');
      ok('W14-F1 mode:none track defeats dual OSC+DCS lock + >4096B CSI & inflated comments');
    }

    // 致命 2: 纯 ASCII 合法 JSON, 24 片 <span></span> 填足 4160B + <!-- + z*180 + <!--<!-- 跨片 -->
    {
      const spanPad = '<span></span>'.repeat(320); // 4160B
      const nestedOpen = '<!--' + 'z'.repeat(180) + '<!--<!--';
      const chunks = [validHead + 'a'.repeat(1100 * 1024) + segs7[0] + spanPad + nestedOpen];
      for (let i = 0; i < 23; i++) chunks.push('-->' + spanPad + nestedOpen);
      chunks.push('-->' + segs7[1] + spanPad + nestedOpen);
      for (let i = 0; i < 23; i++) chunks.push('-->' + spanPad + nestedOpen);
      chunks.push('-->' + segs7[2] + '"}}\n\n');
      handler = async (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(START);
        for (const c of chunks) { res.write(c); await new Promise((r) => setTimeout(r, 2)); }
        res.end();
      };
      const r = await postAn(true);
      assert.equal(r.status, 200);
      assert.ok(r.buf.toString('utf8').includes('event: error'), 'W14-F2 24 片 <!--z*180<!--<!-- 跨片 --> 必须触发 fatal');
      ok('W14-F2 earliest unclosed <!-- beats nested <!--<!-- comment flood');
    }

    // 致命 3: findNormalizedTailSplit 与解码器严格同源 + 端到端流式 \uXX\u00 与 \%1 跨片拼接 OSC
    {
      assert.equal(findNormalizedTailSplit('x'.repeat(300) + '\\uXX\\u00', 256), 304, 'W14-F3 \\uXX\\u00 精确返回 304');
      assert.equal(findNormalizedTailSplit('x'.repeat(300) + '\\%1', 256), 301, 'W14-F3 \\%1 精确返回 301');
      assert.equal(findNormalizedTailSplit('x'.repeat(300) + '\\%C2%9', 256), 301, 'W14-F3 \\%C2%9 精确返回 301');

      for (const [lbl, tailHead, nextHead] of [
        ['\\uXX\\u00 + 1b]0;', '\\uXX\\u00', '1b]0;' + 'z'.repeat(4200) + '\u0007"></span>'],
        ['\\%1 + B]0;', '\\%1', 'B]0;' + 'z'.repeat(4200) + '\u0007"></span>'],
      ]) {
        const openTag = '<span x="' + '\u200B'.repeat(300);
        const pieces = [
          validHead + 'a'.repeat(1100 * 1024) + segs7[0] + openTag + tailHead,
          nextHead + segs7[1] + openTag + tailHead,
          nextHead + segs7[2] + '"}}\n\n',
        ];
        handler = async (_req, res) => {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(START);
          for (const c of pieces) { res.write(c); await new Promise((r) => setTimeout(r, 4)); }
          res.end();
        };
        const r = await postAn(true);
        assert.equal(r.status, 200);
        assert.ok(r.buf.toString('utf8').includes('event: error'), `W14-F3 流式 ${lbl} 必须触发 fatal`);
      }
      ok('W14-F3 strict escape alignment on \\uXX\\u00 & \\%1/%C2%9');
    }
  }

  // (6o) W15 九轮安全审计终审收口回归(<!--> / <!---> 同源正向扫描 + 64 KiB 线性性能压测)
  {
    const validHead = 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"';
    const segs6 = KEY.match(/.{1,6}/g); // 全部 <=6 字节, 任何单片不自命中
    const spanPad = '<span></span>'.repeat(320); // 4160B

    for (const [lbl, trickyOpen] of [
      ['<!--> 伪闭合注释头', '<!-->' + 'z'.repeat(180)],
      ['<!---> 伪闭合注释头', '<!--->' + 'z'.repeat(180)],
    ]) {
      const chunks = [validHead + 'a'.repeat(1100 * 1024) + segs6[0] + spanPad + trickyOpen];
      for (let i = 0; i < 22; i++) chunks.push('-->' + spanPad + trickyOpen);
      chunks.push('-->' + segs6[1] + spanPad + trickyOpen);
      for (let i = 0; i < 22; i++) chunks.push('-->' + spanPad + trickyOpen);
      chunks.push('-->' + segs6[2] + '"}}\n\n');
      handler = async (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(START);
        for (const c of chunks) { res.write(c); await new Promise((r) => setTimeout(r, 2)); }
        res.end();
      };
      const r = await postAn(true);
      assert.equal(r.status, 200);
      assert.ok(r.buf.toString('utf8').includes('event: error'), `W15-F1 ${lbl} 23 片冲刷必须触发 fatal`);
    }
    ok('W15-F1 <!--> and <!---> fake-closing comment heads blocked');

    // 64 KiB '<!--'.repeat(16384) 与 '<a'.repeat(32768) 严格 O(n) < 20ms
    const cmt64k = '<!--'.repeat(16384);
    const tag64k = '<a'.repeat(32768);
    const t0 = Date.now();
    normalizeVisibleForScan(cmt64k, false, { inEscString: 0, mode: 'none', htmlPending: '' }, false);
    findNormalizedTailSplit(cmt64k, 256);
    const msCmt = Date.now() - t0;
    assert.ok(msCmt < 20, `W15-Perf 64KiB <!-- 耗时 ${msCmt}ms 应 < 20ms`);

    const t1 = Date.now();
    normalizeVisibleForScan(tag64k, false, { inEscString: 0, mode: 'none', htmlPending: '' }, false);
    findNormalizedTailSplit(tag64k, 256);
    const msTag = Date.now() - t1;
    assert.ok(msTag < 20, `W15-Perf 64KiB <a 耗时 ${msTag}ms 应 < 20ms`);
    ok(`W15-Perf 64KiB <!-- / <a O(n) (${msCmt}ms / ${msTag}ms)`);
  }

  await new Promise((r) => upstream.close(r));
}

assert.equal(unhandled.length, 0, `不得存在未处理 rejection: ${unhandled.map((e) => e?.message).join('; ')}`);
console.log(`check-r255-proxy-hardening: ${passed} assertion groups passed`);
process.exit(0);
