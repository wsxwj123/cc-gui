// r249b:页面共用部分 client/src/utils/mcpjsonApproval.js —— 提示行文案(接口第 1 节)与各状态下的按钮。
// 用 node:test 写;直接 `node tests/unit/check-r249b-mcpjson-client.mjs` 运行,任一用例失败时退出码为 1。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mcpjsonHintText, mcpjsonDecisions, onMcpjsonChange, notifyMcpjsonChanged } from '../../client/src/utils/mcpjsonApproval.js';

const PENDING = (n) => `工作区 .mcp.json 中有 ${n} 个 MCP 服务器未经批准，未启动。可在 MCP 面板中批准，下一条消息起生效。`;
const BAD = '工作区 .mcp.json 无法解析，其中的 MCP 服务器未启动。';
const PARTIAL = '工作区 .mcp.json 无法完整读取，本会话不启动任何 MCP 服务器。';

test('提示行:按 pending 台数出第一句,有解析不了的出第二句,两者都有时接成一行;都没有、未信任、缺字段为空串', () => {
  const s = (state) => ({ name: state, state });
  assert.equal(mcpjsonHintText({ servers: [s('pending'), { name: 'x', state: 'pending' }, s('approved'), s('rejected')], unparsable: [] }), PENDING(2));
  assert.equal(mcpjsonHintText({ servers: [], unparsable: ['/w/.mcp.json'] }), BAD);
  assert.equal(mcpjsonHintText({ servers: [s('pending')], unparsable: ['/w/.mcp.json'] }), `${PENDING(1)} ${BAD}`);
  assert.equal(mcpjsonHintText({ servers: [s('approved'), s('rejected')], unparsable: [] }), '');
  assert.equal(mcpjsonHintText({ servers: [s('untrusted')], unparsable: ['/w/.mcp.json'] }), '');
  assert.equal(mcpjsonHintText({ servers: [], unparsable: [], unreadable: ['/w/.mcp.json'] }), PARTIAL);
  assert.equal(mcpjsonHintText({ servers: [s('pending')], unparsable: ['/a'], unreadable: ['/b'] }), `${PENDING(1)} ${BAD} ${PARTIAL}`);
  assert.equal(mcpjsonHintText(null), '');
  assert.equal(mcpjsonHintText({}), '');
});

test('按钮:pending 批准/拒绝,approved 拒绝/撤销,rejected 批准/撤销;决定来自别处时不给撤销;其他状态没有按钮', () => {
  assert.deepEqual(mcpjsonDecisions('pending', false), ['approve', 'reject']);
  assert.deepEqual(mcpjsonDecisions('approved', false), ['reject', 'revoke']);
  assert.deepEqual(mcpjsonDecisions('rejected', false), ['approve', 'revoke']);
  assert.deepEqual(mcpjsonDecisions('approved', true), ['reject']);
  assert.deepEqual(mcpjsonDecisions('rejected', true), ['approve']);
  assert.deepEqual(mcpjsonDecisions('untrusted', false), []);
});

test('页面内通知:订阅方收到工作区路径,取消订阅后不再收到,一个订阅方抛错不影响其他', () => {
  const got = [];
  const offBad = onMcpjsonChange(() => { throw new Error('x'); });
  const off = onMcpjsonChange((cwd) => got.push(cwd));
  notifyMcpjsonChanged('/w1');
  off(); offBad();
  notifyMcpjsonChanged('/w2');
  assert.deepEqual(got, ['/w1']);
});
