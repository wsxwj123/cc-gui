// CC-GUI 自有空目录:<家目录>/.claude-gui/native-catalog(只给本人用,0700)。r249a 起,不带工作区的命令行调用
// (--version、--help 能力探测、mcp 子命令、更新命令、读清单进程,以及开发包会话没给 cwd 时)一律在这里起,不在后端进程
// 的工作目录或家目录起:以 npm 包方式启动时,后端的工作目录是启动处,可能是未信任的目录(主会话定稿补充第 1 条,除信任探测
// 子命令外不留例外)。
// 本模块只依赖 node 内置模块:claude-resolver、prompt-cache-env 这类底层模块直接导入它,不经 services/launch-gate.js
// (launch-gate 导入 workspace-trust,workspace-trust 又导入 claude-resolver,经它取会循环导入)。
import { mkdirSync, lstatSync, chmodSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const currentUid = () => (typeof process.getuid === 'function' ? process.getuid() : null);

/**
 * 建好并校验 <home>/.claude-gui/native-catalog:是目录、不是链接、属主是当前用户,权限位多于 0700 时收紧
 * (Windows 跳过属主与权限位)。以前放系统临时目录下的固定名字:Linux 上 /tmp 多人共用,别的本机用户可以预置
 * .claude/settings.json(AUTO-SECURITY-1 第 2 条)。不合格时抛 code 为 OWN_DIR_UNAVAILABLE 的错误,调用方按起不了进程
 * 处理,不换别的目录、不退回后端当前目录。
 */
export function prepareOwnEmptyDir(home = os.homedir(), { platform = process.platform, getuid = currentUid } = {}) {
  const unavailable = () => Object.assign(new Error('CC-GUI 自有空目录不可用:它必须是当前用户自己的目录,不能是链接'), { code: 'OWN_DIR_UNAVAILABLE' });
  const dir = path.join(home, '.claude-gui', 'native-catalog');
  try { mkdirSync(path.dirname(dir), { recursive: true }); } catch { /* 下面按 lstat 判 */ }
  try { mkdirSync(dir, { mode: 0o700 }); } catch { /* 已存在或建不了:下面按 lstat 判 */ }
  let st;
  try { st = lstatSync(dir); } catch { throw unavailable(); }
  if (st.isSymbolicLink() || !st.isDirectory()) throw unavailable();
  if (platform !== 'win32') {
    const uid = getuid();
    if (!Number.isInteger(uid) || st.uid !== uid) throw unavailable();
    if ((st.mode & 0o077) !== 0) {
      try { chmodSync(dir, 0o700); } catch { throw unavailable(); }
    }
  }
  return dir;
}

/** 当前家目录下的 CC-GUI 自有空目录(每次调用都重新校验);不可用时抛 OWN_DIR_UNAVAILABLE。 */
export function ownEmptyDir() {
  return prepareOwnEmptyDir(os.homedir());
}
