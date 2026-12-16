// r249a 单测共用:给夹具工作区预先写 CC-GUI 自己的信任记录,不调真实命令行、不碰 ~/.claude.json。
//
// 为什么需要:r249a 起,工作区未信任时后端不起命令行、不跑会执行仓库配置的 git(发送、旁问、后台派发、清单、用量面板、
// MCP 面板、git 写操作、回退校验与文件还原的续接进程都回 403 或改走只读路径)。后端首次启动之后才建的夹具目录不在
// 「已用过」快照里,算未信任;旧单测要测的是信任之后的行为,先用这里的函数把夹具目录记成已信任。
//
// 写什么:<HOME>/.claude-gui/workspace-trust.json(与 server/services/workspace-trust.js 同一格式),每个目录按真实路径
// (Windows 转小写)同时写进两栏:
//   · ccGui:用户在 CC-GUI 里点「信任」、命令行版本低于门槛时记下的那种(按根判定;git 仓库根与 git 外的目录,根就是它自己);
//   · legacy:「已用过」那一栏(按目录判定)。起命令行前的同步检查(launch-gate.js 的 isTrustedSync)只认本次运行已判定过的
//     结果、这一栏与家目录,不认 ccGui;只写 ccGui 的话,不经路由门禁、直接调服务函数起进程的用例仍会被拒。
// 文件已存在时合并(保留原有各栏);原本不存在时新建,snapshotAt 为 null —— 后端随后启动时见文件已存在,不再拍「已用过」快照。
//
// 用法:
//   import { pretrust, pretrustInProcess } from './helpers/pretrust.mjs';
//   · 后端在子进程里跑:建好夹具目录后、起后端之前调用 pretrust(dir) 或 pretrust([dirA, dirB])。
//   · 服务端模块在本进程里(import 了 routes/ 或 services/):建好夹具目录后、发第一个请求或调服务函数之前
//     await pretrustInProcess(dir)。它写完记录后重置本进程信任模块的运行期状态并重新读记录文件(已判定过的未信任结果一并清掉)。
//   · 两者都接受 { home } 指定家目录(默认 os.homedir(),即当前 $HOME / %USERPROFILE%),返回写入的真实路径数组。
//   · 目录必须已存在(取真实路径);不要传家目录本身(家目录只在本次运行内有效,不进记录)。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const keyOf = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);

export function pretrust(dirs, { home = os.homedir() } = {}) {
  const list = (Array.isArray(dirs) ? dirs : [dirs]).map((d) => keyOf(fs.realpathSync.native(String(d))));
  const file = path.join(home, '.claude-gui', 'workspace-trust.json');
  let cur = null;
  try { cur = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* 不存在或坏:新建 */ }
  const strs = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x) : []);
  const body = {
    version: 1,
    snapshotAt: typeof cur?.snapshotAt === 'string' ? cur.snapshotAt : null,
    legacy: [...new Set([...strs(cur?.legacy), ...list])],
    ccGui: [...new Set([...strs(cur?.ccGui), ...list])],
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
  return list;
}

export async function pretrustInProcess(dirs, opts = {}) {
  const list = pretrust(dirs, opts);
  const wt = await import(new URL('../../../server/services/workspace-trust.js', import.meta.url).href);
  wt._resetTrustStateForTest();
  await wt.ensureTrustInit();
  return list;
}
