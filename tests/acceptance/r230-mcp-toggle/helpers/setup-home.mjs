#!/usr/bin/env node
// 建主隔离家目录:用户范围夹具服务器、界面停用表里的旧条目(v09)、夹具插件(真命令行安装)。只写 R230_HOME 下;由 run.sh 在 sandbox-exec 里调用。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { HOME, RES, NODE, CLAUDE, SUITE, mkHome, stdioSrv, put } from './lib.mjs';

const servers = {};
// 各用例各用自己的服务器,避免互相影响(全局停用 / 删除类用例只动自己的那个)
for (const n of ['s01', 's02', 's04', 's06', 's09u', 's10u', 's11', 's12', 's13x']) servers[n] = stdioSrv(n);
servers.s05 = stdioSrv('s05', 'slow');
servers['s.dot'] = stdioSrv('sdot');
servers['h.dot'] = { type: 'http', url: `http://127.0.0.1:${process.env.R230_DEAD_PORT}/mcp` };
mkHome('main', { home: HOME, servers });

// 第 9 条的 V:后端启动之前就写在界面停用表里(模拟旧版留下的条目)
const v = stdioSrv('v09');
put(path.join(HOME, '.claude', 'gui', 'disabled-mcp.json'), { v09: { name: 'v09', transport: 'stdio', scope: 'user', command: v.command, args: v.args, env: {} } });

// 夹具插件:本地市场 + 带一个 stdio MCP 服务器的插件
const MKT = path.join(HOME, 'fixtures', 'mkt');
put(path.join(MKT, '.claude-plugin', 'marketplace.json'), { name: 'r230mkt', owner: { name: 'r230' }, plugins: [{ name: 'r230plug', source: './plugins/r230plug', description: 'R230 fixture plugin', version: '0.0.1' }] });
const PL = path.join(MKT, 'plugins', 'r230plug');
put(path.join(PL, '.claude-plugin', 'plugin.json'), { name: 'r230plug', version: '0.0.1', description: 'R230 fixture plugin' });
put(path.join(PL, '.mcp.json'), { mcpServers: { 'plug-stdio': stdioSrv('plstdio') } });
const run = (args) => {
  const r = spawnSync(CLAUDE, args, { encoding: 'utf8', cwd: HOME, env: { ...process.env, HOME, USERPROFILE: HOME, CU_TEST_HOME: HOME, DISABLE_AUTOUPDATER: '1' }, timeout: 120_000 });
  if (r.status !== 0) throw new Error(`失败 claude ${args.join(' ')}\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
};
console.log(run(['plugin', 'marketplace', 'add', MKT]));
console.log(run(['plugin', 'install', 'r230plug@r230mkt']));
fs.writeFileSync(path.join(RES, 'setup-done'), String(Date.now()));
void NODE; void SUITE;
