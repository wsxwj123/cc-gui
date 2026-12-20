// r249b:页面共用部分 client/src/utils/mcpjsonApproval.js —— 提示行文案(接口第 1 节)与各状态下的按钮。
// 用 node:test 写;直接 `node tests/unit/check-r249b-mcpjson-client.mjs` 运行,任一用例失败时退出码为 1。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mcpjsonHintText, mcpjsonDecisions, onMcpjsonChange, notifyMcpjsonChanged, mcpjsonCommandLine } from '../../client/src/utils/mcpjsonApproval.js';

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

test('r249-14 批准行命令行:command 加 args 原样空格连接;缺 command、非数组/非字符串项安全处理', () => {
  assert.equal(mcpjsonCommandLine({ command: 'npx', args: ['-y', 'pkg'] }), 'npx -y pkg');
  assert.equal(mcpjsonCommandLine({ command: 'node', args: [] }), 'node');
  assert.equal(mcpjsonCommandLine({ command: '/usr/bin/env', args: ['A=1', 'run-tool'] }), '/usr/bin/env A=1 run-tool');
  assert.equal(mcpjsonCommandLine({ name: 'http', state: 'pending' }), '', '没有 command 的空串');
  assert.equal(mcpjsonCommandLine({ command: 'node', args: ['a', 7, null, 'b'] }), 'node a b', '非字符串项略过');
  assert.equal(mcpjsonCommandLine({ command: 42, args: 'x' }), '', '畸形值按无处理');
  assert.equal(mcpjsonCommandLine({ command: '   ' }), '', '空白 command 按无处理');
  assert.equal(mcpjsonCommandLine(null), '');
  assert.equal(mcpjsonCommandLine(undefined), '');
});

test('r249-14 接线:批准行显示命令行(带完整 title);批准后本地更新保留 command/args', () => {
  const panel = readFileSync(new URL('../../client/src/components/MCPPanel.jsx', import.meta.url), 'utf8');
  assert.match(panel, /import\s*\{[^}]*\bmcpjsonCommandLine\b[^}]*\}\s*from\s*'\.\.\/utils\/mcpjsonApproval\.js'/);
  // 批准状态一行内渲染命令行,且悬停可看全
  const line = panel.slice(panel.indexOf('const approvalLine'), panel.indexOf('const wsErrorLine'));
  assert.ok(line.includes('mcpjsonCommandLine(a)'), 'approvalLine 须用 mcpjsonCommandLine 拼命令行');
  assert.match(line, /title=\{cmdLine\}/, '命令行截断显示时 title 给全文');
  assert.ok(line.includes('font-mono'), '命令行用等宽字体');
  assert.match(panel, /\.\.\.x,\s*state:\s*result\.state/, '批准后本地更新须展开原条目,保留 command/args');
  // 服务端 servers 条目形状不变,命令信息在 mcpjson.commands 按名字给出;面板派生时合入条目再交给 mcpjsonCommandLine
  assert.match(panel, /\.commands\b/, '面板须读 mcpjson.commands');
  // wsState 初始为 null,绝不可无空值保护裸写 wsState.mcpjson
  assert.doesNotMatch(panel, /const\s+mcpjsonCmds\s*=\s*wsState\.mcpjson/, 'wsState 初始为 null,读 mcpjson.commands 须带空值/wsReady 保护');
  const app = readFileSync(new URL('../../client/src/App.jsx', import.meta.url), 'utf8');
  assert.doesNotMatch(app, /<ErrorBoundary\s+label="面板">/, '右侧面板 ErrorBoundary 须带 key={rightPanel},避免单个面板报错后切到其他面板仍卡在报错态');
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
