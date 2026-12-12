#!/usr/bin/env node
// r229 第二轮夹具补充(在 setup-fixtures.mjs 之后跑,只写隔离家目录 H 与隔离工作区 W):
// 个人设置去掉 enableAllProjectMcpServers(项目 .mcp.json 的服务器回到「未批准」),个人 / 项目 / local 三层各配会话开始与结束钩子,
// 个人 MCP 加名字带「.」与空格的两个 stdio 服务器。用法: setup-fixtures-r2.mjs <H> <W> <SP> <RES> <NODE>
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
const [H, W, SP, RES, NODE] = process.argv.slice(2);
const HOOKLOG = join(RES, 'hook-marks.log');
const LOG = join(RES, 'mcp-launch.log');
const hook = (tag) => [{ hooks: [{ type: 'command', command: `echo "${tag} $(date +%s)" >> "${HOOKLOG}"` }] }];
const hooks = (who) => ({ SessionStart: hook(`${who}-SessionStart`), SessionEnd: hook(`${who}-SessionEnd`) });
const userSettingsFile = join(H, '.claude', 'settings.json');
const us = JSON.parse(readFileSync(userSettingsFile, 'utf8'));
delete us.enableAllProjectMcpServers;
us.hooks = hooks('user');
writeFileSync(userSettingsFile, JSON.stringify(us, null, 2));
mkdirSync(join(W, '.claude'), { recursive: true });
writeFileSync(join(W, '.claude', 'settings.json'), JSON.stringify({ hooks: hooks('project') }, null, 2));
writeFileSync(join(W, '.claude', 'settings.local.json'), JSON.stringify({ hooks: hooks('local') }, null, 2));
const cj = JSON.parse(readFileSync(join(H, '.claude.json'), 'utf8'));
const stdio = (tag) => ({ type: 'stdio', command: NODE, args: [join(SP, 'mcp-stdio.mjs'), tag, LOG] });
cj.mcpServers['r229.dot'] = stdio('dot');
cj.mcpServers['r229 space'] = stdio('space');
// 第一轮夹具把 MCP 日志写到 e1-mcp-launch.log;这里统一改到本轮的 RES
for (const v of Object.values(cj.mcpServers)) if (Array.isArray(v.args) && v.args.length === 3) v.args[2] = LOG;
writeFileSync(join(H, '.claude.json'), JSON.stringify(cj, null, 2));
const pm = join(W, '.mcp.json');
const p = JSON.parse(readFileSync(pm, 'utf8'));
for (const v of Object.values(p.mcpServers)) if (Array.isArray(v.args)) v.args[2] = LOG;
writeFileSync(pm, JSON.stringify(p, null, 2));
const plm = join(H, 'fixtures', 'mkt', 'plugins', 'r229plug', '.mcp.json');
const pl = JSON.parse(readFileSync(plm, 'utf8'));
for (const v of Object.values(pl.mcpServers)) if (Array.isArray(v.args)) v.args[2] = LOG;
writeFileSync(plm, JSON.stringify(pl, null, 2));
const plh = join(H, 'fixtures', 'mkt', 'plugins', 'r229plug', 'hooks', 'hooks.json');
writeFileSync(plh, JSON.stringify({ hooks: hooks('plugin') }, null, 2));
console.log('r2 fixtures patched');
