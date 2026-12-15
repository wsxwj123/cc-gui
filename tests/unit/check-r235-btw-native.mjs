#!/usr/bin/env node
// r235:旁问在有会话进程时改走命令行原生旁问(askSideQuestionNative)。这里只测结果映射与参数整形的分支;
// 真命令行下的整条链路(空闲 / 回合进行中 / 取消 / 上游出错 / 兜底)由 tests/acceptance/r235-btw-native/ 覆盖。
// query 用最小替身:只提供 askSideQuestion,形态照开发包 0.3.318 的实测(返回 {response, synthetic} 或 null,
// abort 时以 AbortError 拒绝,命令行不认时抛 Unsupported control request subtype)。
import assert from 'node:assert/strict';
import { askSideQuestionNative } from '../../server/routes/chat.js';

const fakeQuery = (impl) => {
  const calls = [];
  return { calls, askSideQuestion: async (q, opts) => { calls.push({ q, opts }); return impl(q, opts); } };
};

// 1. 正常回答:原文返回(不 trim);history 映射成 {question, response},最近 20 轮、问 4k、答 8k,问或答为空的条目丢掉;signal 透传
{
  const ac = new AbortController();
  const q = fakeQuery(() => ({ response: ' 答案 2 \n', synthetic: false }));
  const history = [
    ...Array.from({ length: 22 }, (_, i) => ({ q: `问${i}`, a: `答${i}` })),
    { q: 'x'.repeat(5000), a: 'y'.repeat(9000) },
    { q: '只有问', a: '' },
    { q: '  ', a: '只有答' },
    null,
  ];
  const out = await askSideQuestionNative(q, '1+1?', history, { signal: ac.signal });
  assert.deepEqual(out, { answer: ' 答案 2 \n' });
  assert.equal(q.calls.length, 1);
  const { q: question, opts } = q.calls[0];
  assert.equal(question, '1+1?');
  assert.equal(opts.signal, ac.signal);
  // 先取最近 20 条(含后 4 条特殊项),再丢空项 → 问6..问21 共 16 条 + 超长那条
  assert.equal(opts.history.length, 17);
  assert.deepEqual(opts.history[0], { question: '问6', response: '答6' });
  assert.deepEqual(opts.history[15], { question: '问21', response: '答21' });
  assert.equal(opts.history[16].question.length, 4000);
  assert.equal(opts.history[16].response.length, 8000);
  assert.ok(opts.history.every((h) => Object.keys(h).join() === 'question,response'));
}

// 2. 没有 history / history 不是数组:传空数组(开发包对空数组不带 history 字段)
{
  const q = fakeQuery(() => ({ response: 'ok', synthetic: false }));
  await askSideQuestionNative(q, 'q', undefined, {});
  await askSideQuestionNative(q, 'q', 'bad', {});
  assert.deepEqual(q.calls.map((c) => c.opts.history), [[], []]);
}

// 3. 命令行回 null / 空文本 / 非字符串 → 模型无回答
for (const ret of [null, undefined, { response: '' }, { response: '  \n' }, { response: 42 }]) {
  const out = await askSideQuestionNative(fakeQuery(() => ret), 'q', [], {});
  assert.deepEqual(out, { error: '旁问失败:模型无回答' }, `返回 ${JSON.stringify(ret)} 时应判无回答`);
}

// 4. synthetic 为真 = API 错误写成的合成回答 → 按失败返回原文,不当正文
{
  const text = '(API error: 500 {"type":"error"} check your inference gateway (127.0.0.1:7743).)';
  assert.deepEqual(await askSideQuestionNative(fakeQuery(() => ({ response: text, synthetic: true })), 'q', [], {}),
    { error: text });
  assert.deepEqual(await askSideQuestionNative(fakeQuery(() => ({ response: '', synthetic: true })), 'q', [], {}),
    { error: '旁问失败:模型无回答' });
}

// 5. 命令行不认 side_question → null(调用方改走子进程做法)
{
  const q = fakeQuery(() => { throw new Error('Unsupported control request subtype: side_question'); });
  assert.equal(await askSideQuestionNative(q, 'q', [], {}), null);
}

// 6. 取消:真 AbortController 触发,替身照开发包以 AbortError 拒绝;超时与客户端断开文案不同
{
  const hang = () => fakeQuery((_, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(new DOMException('This operation was aborted', 'AbortError')), { once: true });
  }));
  let timedOut = false;
  const ac1 = new AbortController();
  const p1 = askSideQuestionNative(hang(), 'q', [], { signal: ac1.signal, timedOut: () => timedOut });
  setTimeout(() => { timedOut = true; ac1.abort(); }, 20);
  assert.deepEqual(await p1, { error: '旁问失败:超时' });

  const ac2 = new AbortController();
  const p2 = askSideQuestionNative(hang(), 'q', [], { signal: ac2.signal, timedOut: () => false });
  setTimeout(() => ac2.abort(), 20);
  assert.deepEqual(await p2, { error: '旁问失败:已取消' });
}

// 7. 其他异常(进程中途退出等)→ 失败文案带原因,不回落
{
  const q = fakeQuery(() => { throw new Error('Query closed before response received'); });
  assert.deepEqual(await askSideQuestionNative(q, 'q', [], {}), { error: '旁问失败:Query closed before response received' });
}

console.log('check-r235-btw-native: OK');
