// r249c 共用帮手:给各套件的「假 claude」补一个只读的 `claude workspace-trust --json` 应答。
// 后端(r249a 起)在判定工作区是否已信任时会在工作区目录里运行 `claude workspace-trust --json`;
// 假命令行原来不认这个子命令,会被当成一次普通启动,于是信任判定落空、发送被 403 挡下。
//
// 本文件只模仿真实命令行的这一个子命令:读 $HOME/.claude.json(套件自己的隔离家目录),
// 工作目录本身或它的某一级上级目录在 projects 里有 hasTrustDialogAccepted === true 就答 trusted:true,
// 输出形状与真实命令行 2.1.341 一致({"trusted":…,"directory":…,…}),退出码 0。
// 其余参数一概不管,原样放行给假命令行自己的逻辑。用法:在假命令行脚本最前面 `import '<相对路径>/fake-workspace-trust.mjs';`
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
if (args[0] === 'workspace-trust') {
  let cwd = process.cwd();
  try { cwd = fs.realpathSync(cwd); } catch { /* 取不到就用原值 */ }
  let projects = {};
  try {
    const obj = JSON.parse(fs.readFileSync(path.join(process.env.HOME || '.', '.claude.json'), 'utf8'));
    if (obj && typeof obj.projects === 'object' && obj.projects) projects = obj.projects;
  } catch { /* 没有配置文件 = 没有信任记录 */ }
  let trusted = false;
  for (let d = cwd; ; d = path.dirname(d)) {
    if (projects[d] && projects[d].hasTrustDialogAccepted === true) { trusted = true; break; }
    if (path.dirname(d) === d) break;
  }
  process.stdout.write(`${JSON.stringify({ trusted, directory: cwd, sandbox_limits_files: false, may_renew_sign_in: true, logout_may_start: true })}\n`);
  process.exit(0);
}
