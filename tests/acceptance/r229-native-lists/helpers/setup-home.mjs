#!/usr/bin/env node
// 建隔离家目录夹具:先跑从 .devflow 复制来的两个夹具脚本,再补本套件需要的(假上游、停用自动更新、端口),
// 最后用真命令行装夹具插件。只写 R229_HOME 下的东西;由 run.sh 在 sandbox-exec 里调用。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const E = process.env;
const H = E.R229_HOME, RES = E.R229_RES, SP = path.join(E.R229_SUITE, 'fixtures');
const NODE = E.R229_NODE, CLAUDE = E.R229_CLAUDE_REAL;
const W = path.join(H, 'work', 'main');
fs.mkdirSync(W, { recursive: true });
const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', cwd: H, env: { ...process.env, HOME: H, USERPROFILE: H, CU_TEST_HOME: H, DISABLE_AUTOUPDATER: '1' }, timeout: 120_000, ...opts });
  if (r.status !== 0) throw new Error(`失败 ${cmd} ${args.join(' ')}\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
};
console.log(run(NODE, [path.join(SP, 'setup-fixtures.mjs'), H, W, SP, RES, NODE]));
console.log(run(NODE, [path.join(SP, 'setup-fixtures-r2.mjs'), H, W, SP, RES, NODE]));

// 个人设置:env 指向假上游、停用自动更新;保留夹具脚本写的钩子
const sf = path.join(H, '.claude', 'settings.json');
const st = JSON.parse(fs.readFileSync(sf, 'utf8'));
st.env = { DISABLE_AUTOUPDATER: '1', ANTHROPIC_BASE_URL: `http://127.0.0.1:${E.R229_UP_PORT}`, ANTHROPIC_AUTH_TOKEN: 'fake-r229-token' };
fs.writeFileSync(sf, JSON.stringify(st, null, 2));

// 个人 MCP:http 夹具与无人监听的 http 地址换成本次挑的端口
const cf = path.join(H, '.claude.json');
const cj = JSON.parse(fs.readFileSync(cf, 'utf8'));
cj.mcpServers['r229-http'].url = `http://127.0.0.1:${E.R229_MCPH_PORT}/mcp`;
cj.mcpServers['r229-dead-http'].url = `http://127.0.0.1:${E.R229_DEAD_PORT}/mcp`;
fs.writeFileSync(cf, JSON.stringify(cj, null, 2));

// 压掉「本次更新」弹层与权限引导(它们会盖住输入框)
const gui = path.join(H, '.claude-gui');
const ver = JSON.parse(fs.readFileSync(path.join(E.R229_WORKTREE, 'package.json'), 'utf8')).version;
fs.mkdirSync(gui, { recursive: true });
fs.writeFileSync(path.join(gui, 'prefs.json'), JSON.stringify({ releaseNotesSeen: ver }, null, 2));
fs.writeFileSync(path.join(gui, 'permission-guide-shown.flag'), '2026-09-15T00:00:00.000Z');

// 用真命令行装夹具插件
console.log(run(CLAUDE, ['plugin', 'marketplace', 'add', path.join(H, 'fixtures', 'mkt')]));
console.log(run(CLAUDE, ['plugin', 'install', 'r229plug@r229mkt']));
console.log(run(CLAUDE, ['plugin', 'list']));
fs.writeFileSync(path.join(RES, 'setup-done'), String(Date.now()));
