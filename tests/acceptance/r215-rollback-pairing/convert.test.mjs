// r215-rollback-pairing · 转换代理函数级核对(不起后端、不联网):
// 手工构造与真实命令行续接时「实际发出的消息」同结构的请求体(角色、内容块种类、调用与结果编号照取样表;文字一律中性占位),
// 交给 server/services/anthropic-proxy.js 的 normalizeMessagesForCompat 与 server/services/openai-proxy.js 的 buildOpenAIRequest。
// 这一组修复前后都应为绿(转换代理对这些形态本来就不该改动、不该丢配对)。
import test from 'node:test';
import assert from 'node:assert/strict';

const { normalizeMessagesForCompat } = await import(new URL('../../../server/services/anthropic-proxy.js', import.meta.url).href);
const { buildOpenAIRequest } = await import(new URL('../../../server/services/openai-proxy.js', import.meta.url).href);

const t = (s) => ({ type: 'text', text: s });
const use = (id) => ({ type: 'tool_use', id, name: 'Bash', input: { command: 'x' } });
const res = (id, err = false, body = '占位') => ({ type: 'tool_result', tool_use_id: id, content: body, ...(err ? { is_error: true } : {}) });
const U = (...c) => ({ role: 'user', content: c });
const A = (...c) => ({ role: 'assistant', content: c });
const TOOLS = [{ name: 'Bash', description: '占位', input_schema: { type: 'object', properties: {} } }];

const FORMS = {
  中间没有结果的调用已被整次丢掉: [U(t('占位1'), t('占位2')), A(t('占位3')), U(t('占位4'), t('占位5'), t('占位6'))],
  末尾没有结果的调用被补出错结果: [U(t('占位1')), A(use('toolu_c1')), U(res('toolu_c1', true)), A(t('占位2')), U(t('占位3'))],
  末尾一组并行都没有结果: [U(t('占位1')), A(use('toolu_c2a'), use('toolu_c2b')), U(res('toolu_c2a', true), res('toolu_c2b', true)), A(t('占位2')), U(t('占位3'))],
  中间并行只有一条有结果: [U(t('占位1')), A(use('toolu_c3a')), U(res('toolu_c3a', false, '占位输出'), t('占位2')), A(t('占位3')), U(t('占位4'))],
  这次回滚拆开且在中间: [U(t('占位1'), t('占位2')), A(t('No response requested.')), U(t('占位3'))],
  末尾后只有排队记录: [U(t('占位1')), A(use('toolu_c4')), U(res('toolu_c4', true)), A(t('占位2')), U(t('占位3'))],
};
const body = (messages) => ({ model: 'claude-sonnet-4-5', max_tokens: 64, stream: false, tools: TOOLS, messages });

function anthropicProblems(msgs) {
  const out = [];
  msgs.forEach((m, i) => {
    const bl = Array.isArray(m.content) ? m.content : [];
    if (m.role === 'assistant') {
      const ids = bl.filter((b) => b.type === 'tool_use').map((b) => b.id);
      const next = Array.isArray(msgs[i + 1]?.content) ? msgs[i + 1].content : [];
      const got = new Set(next.filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id));
      for (const id of ids) if (!got.has(id)) out.push(`第${i}条助手消息的调用 ${id} 下一条用户消息里没有结果`);
    }
    if (m.role === 'user') {
      const prev = Array.isArray(msgs[i - 1]?.content) ? msgs[i - 1].content : [];
      const have = new Set(prev.filter((b) => b.type === 'tool_use').map((b) => b.id));
      for (const b of bl) if (b.type === 'tool_result' && !have.has(b.tool_use_id)) out.push(`第${i}条用户消息的结果 ${b.tool_use_id} 上一条助手消息里没有对应调用`);
    }
  });
  return out;
}
function openaiProblems(msgs) {
  const out = [];
  msgs.forEach((m, i) => {
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const need = new Set(m.tool_calls.map((c) => c.id)); let j = i + 1;
      while (msgs[j]?.role === 'tool') { need.delete(msgs[j].tool_call_id); j += 1; }
      if (need.size) out.push(`第${i}条带 tool_calls 的助手消息后面没有紧跟覆盖 ${[...need].join(',')} 的 tool 消息`);
    }
    if (m.role === 'tool') {
      let k = i - 1; while (msgs[k]?.role === 'tool') k -= 1;
      const prev = msgs[k];
      if (!(prev?.role === 'assistant' && Array.isArray(prev.tool_calls) && prev.tool_calls.some((c) => c.id === m.tool_call_id))) out.push(`第${i}条 tool 消息(${m.tool_call_id})前面没有对应调用`);
    }
  });
  return out;
}

test('Anthropic侧整理_命令行实际发出的各形态_整理后仍配对且与整理前完全相同', () => {
  const bad = [];
  for (const [name, messages] of Object.entries(FORMS)) {
    assert.deepEqual(anthropicProblems(messages), [], `${name}:夹具自检,命令行发出的消息本身应配对`);
    const after = JSON.parse(normalizeMessagesForCompat(Buffer.from(JSON.stringify(body(messages)))).toString('utf-8')).messages;
    for (const p of anthropicProblems(after)) bad.push(`${name}:${p}`);
    if (JSON.stringify(after) !== JSON.stringify(messages)) bad.push(`${name}:整理前后不相同(整理不应改动已配对的消息)\n    前 ${JSON.stringify(messages)}\n    后 ${JSON.stringify(after)}`);
  }
  assert.deepEqual(bad, [], `\n${bad.join('\n')}`);
});

test('OpenAI侧转换_命令行实际发出的各形态_每组调用后紧跟全部结果且每个结果前有调用', () => {
  const bad = [];
  for (const [name, messages] of Object.entries(FORMS)) {
    const oa = buildOpenAIRequest(body(messages)).messages;
    for (const p of openaiProblems(oa)) bad.push(`${name}:${p}`);
    const ids = messages.flatMap((m) => m.content.filter((b) => b.type === 'tool_use').map((b) => b.id));
    const calls = oa.flatMap((m) => (m.tool_calls || []).map((c) => c.id));
    if (JSON.stringify(calls) !== JSON.stringify(ids)) bad.push(`${name}:转换后的调用编号应与原请求一致,期望 ${ids.join(',')} 实际 ${calls.join(',')}`);
  }
  assert.deepEqual(bad, [], `\n${bad.join('\n')}`);
});
