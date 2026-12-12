#!/usr/bin/env node
// r229 夹具:只写隔离家目录 H 与隔离工作区 W。用法: setup-fixtures.mjs <H> <W> <SP> <RES> <NODE>
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
const [H, W, SP, RES, NODE] = process.argv.slice(2);
const put = (p, s) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, typeof s === 'string' ? s : JSON.stringify(s, null, 2)); };
const md = (fm, body = 'Say hi.') => `---\n${Object.entries(fm).map(([k, v]) => `${k}: ${v}`).join('\n')}\n---\n\n${body}\n`;
const LOG = join(RES, 'e1-mcp-launch.log');
const HOOKLOG = join(RES, 'e1-hook-marks.log');
const stdio = (tag) => ({ type: 'stdio', command: NODE, args: [join(SP, 'mcp-stdio.mjs'), tag, LOG] });
// 用户级:设置(会话开始钩子写标记)、命令、技能、代理、MCP
put(join(H, '.claude', 'settings.json'), {
  enableAllProjectMcpServers: true,
  hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `echo "user-SessionStart $(date +%s)" >> "${HOOKLOG}"` }] }] },
});
put(join(H, '.claude', 'commands', 'u-cmd.md'), md({ description: 'R229 user command' }));
put(join(H, '.claude', 'skills', 'u-skill', 'SKILL.md'), md({ name: 'u-skill', description: 'R229 user skill' }));
put(join(H, '.claude', 'agents', 'u-agent.md'), md({ name: 'u-agent', description: 'R229 user agent', model: 'haiku' }, 'You are a user agent.'));
put(join(H, '.claude.json'), {
  hasCompletedOnboarding: true,
  mcpServers: {
    'r229-stdio': stdio('ustdio'),
    'r229-http': { type: 'http', url: 'http://127.0.0.1:6864/mcp' },
    'r229-dead-stdio': { type: 'stdio', command: '/nonexistent/r229-no-such-cmd', args: [] },
    'r229-dead-http': { type: 'http', url: 'http://127.0.0.1:6865/mcp' },
  },
});
// 项目级:命令、技能、代理、.mcp.json
put(join(W, '.claude', 'commands', 'p-cmd.md'), md({ description: 'R229 project command' }));
put(join(W, '.claude', 'skills', 'p-skill', 'SKILL.md'), md({ name: 'p-skill', description: 'R229 project skill' }));
put(join(W, '.claude', 'agents', 'p-agent.md'), md({ name: 'p-agent', description: 'R229 project agent' }, 'You are a project agent.'));
put(join(W, '.mcp.json'), { mcpServers: { 'r229-proj-stdio': stdio('pstdio') } });
// 本地插件市场 + 插件(命令、技能、代理、钩子、MCP)
const MKT = join(H, 'fixtures', 'mkt');
put(join(MKT, '.claude-plugin', 'marketplace.json'), {
  name: 'r229mkt', owner: { name: 'r229' },
  plugins: [{ name: 'r229plug', source: './plugins/r229plug', description: 'R229 fixture plugin', version: '0.0.1' }],
});
const PL = join(MKT, 'plugins', 'r229plug');
put(join(PL, '.claude-plugin', 'plugin.json'), { name: 'r229plug', version: '0.0.1', description: 'R229 fixture plugin' });
put(join(PL, 'commands', 'pl-cmd.md'), md({ description: 'R229 plugin command' }));
put(join(PL, 'skills', 'pl-skill', 'SKILL.md'), md({ name: 'pl-skill', description: 'R229 plugin skill' }));
put(join(PL, 'agents', 'pl-agent.md'), md({ name: 'pl-agent', description: 'R229 plugin agent' }, 'You are a plugin agent.'));
put(join(PL, 'hooks', 'hooks.json'), { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `echo "plugin-SessionStart $(date +%s)" >> "${HOOKLOG}"` }] }] } });
put(join(PL, '.mcp.json'), { mcpServers: { 'plug-stdio': stdio('plstdio') } });
console.log('fixtures written');
