// r249c 共用帮手:旧验收套件的「准备步骤」——开测前把测试工作区登记为已信任(r249a),
// 并(需要时)把工作区 .mcp.json 里要启动的服务器登记为已批准(r249b)。
//
// 只写套件自己的隔离家目录与夹具工作区,不碰真实的 ~/.claude.json;不用任何环境变量或「测试模式」绕过检查,
// 走的是接口文件写明的合法登记做法:
//   · 信任:~/.claude.json 里 projects["<工作区根的真实路径>"].hasTrustDialogAccepted = true(与命令行共用的信任记录);
//   · 批准:工作区根的 .claude/settings.local.json 里 enabledMcpjsonServers 数组。
// 「根」的算法照接口文件:工作区在 git 仓库里时是主仓根(取 git 的公共目录的上级),否则是工作区本身。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/** 工作区的「根」真实路径:git 仓库里取主仓根,否则取工作区自己。 */
export function workspaceRoot(workspace) {
  fs.mkdirSync(workspace, { recursive: true });
  const real = fs.realpathSync(workspace);
  const r = spawnSync('git', ['-C', real, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
    encoding: 'utf8', timeout: 10_000,
    env: { PATH: process.env.PATH || '', HOME: '/nonexistent', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  if (r.status === 0 && r.stdout.trim()) {
    const common = fs.realpathSync(r.stdout.trim());
    if (path.basename(common) === '.git') return path.dirname(common);
  }
  return real;
}

/** 写临时文件再改名,读者不会读到半截。 */
function writeJsonAtomic(file, obj) {
  const tmp = `${file}.r249c-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

/**
 * 把 workspace 登记为已信任:读-改-写 <home>/.claude.json,只动 projects[<根>].hasTrustDialogAccepted。
 * home 必须是套件自己的隔离家目录。返回登记用的键(根的真实路径)。
 */
export function pretrustWorkspace(home, workspace) {
  const key = workspaceRoot(workspace);
  const file = path.join(home, '.claude.json');
  let obj = {};
  try { obj = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { obj = {}; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) obj = {};
  if (!obj.projects || typeof obj.projects !== 'object' || Array.isArray(obj.projects)) obj.projects = {};
  const entry = obj.projects[key] && typeof obj.projects[key] === 'object' ? obj.projects[key] : {};
  obj.projects[key] = { ...entry, hasTrustDialogAccepted: true };
  fs.mkdirSync(home, { recursive: true });
  writeJsonAtomic(file, obj);
  return key;
}

/** 把 .mcp.json 里的服务器登记为已批准:写工作区根的 .claude/settings.local.json 的 enabledMcpjsonServers。 */
export function approveMcpServers(workspace, names) {
  const root = workspaceRoot(workspace);
  const dir = path.join(root, '.claude');
  const file = path.join(dir, 'settings.local.json');
  fs.mkdirSync(dir, { recursive: true });
  let obj = {};
  try { obj = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { obj = {}; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) obj = {};
  const cur = Array.isArray(obj.enabledMcpjsonServers) ? obj.enabledMcpjsonServers : [];
  obj.enabledMcpjsonServers = [...new Set([...cur, ...names])];
  writeJsonAtomic(file, obj);
  return file;
}

/**
 * 后端已经起来之后,走对外的信任接口登记(接口文件的「设工作区为已信任」):
 * 先 GET /api/workspace-trust 取返回体的 root,再 POST /api/workspace-trust {cwd, expectRoot}。
 * 假命令行版本低于 2.1.341 的套件用这一种(此时后端只记在 CC-GUI 自己这里,不读也不写 ~/.claude.json)。
 */
export async function pretrustViaApi(base, workspace) {
  fs.mkdirSync(workspace, { recursive: true });
  const cwd = fs.realpathSync(workspace);
  const g = await fetch(`${base}/api/workspace-trust?cwd=${encodeURIComponent(cwd)}`);
  const gb = await g.json().catch(() => null);
  if (g.status !== 200 || !gb || !gb.root) throw new Error(`夹具前置:GET /api/workspace-trust 应 200 且带 root,实际 ${g.status} ${JSON.stringify(gb)}`);
  const p = await fetch(`${base}/api/workspace-trust`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cwd, expectRoot: gb.root }) });
  const pb = await p.json().catch(() => null);
  if (p.status !== 200) throw new Error(`夹具前置:POST /api/workspace-trust 应 200,实际 ${p.status} ${JSON.stringify(pb)}`);
  return pb;
}

/**
 * 同 pretrustWorkspace,另外在 <home>/.claude/.claude.json 也登记一份。
 * 套件的 claude 垫片若把真实命令行的 CLAUDE_CONFIG_DIR 指到 <home>/.claude,命令行读的是这一份(假命令行与后端读 <home>/.claude.json)。
 */
export function pretrustWorkspaceAlsoConfigDir(home, workspace) {
  const key = pretrustWorkspace(home, workspace);
  const file = path.join(home, '.claude', '.claude.json');
  let obj = {};
  try { obj = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { obj = {}; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) obj = {};
  if (!obj.projects || typeof obj.projects !== 'object' || Array.isArray(obj.projects)) obj.projects = {};
  const entry = obj.projects[key] && typeof obj.projects[key] === 'object' ? obj.projects[key] : {};
  obj.projects[key] = { ...entry, hasTrustDialogAccepted: true };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeJsonAtomic(file, obj);
  return key;
}
