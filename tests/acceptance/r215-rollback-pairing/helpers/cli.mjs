// 在系统沙箱里起真实命令行(默认禁止一切出站网络连接,只放行假上游端口),env -i 级别的干净环境。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { HOME, WS, ROOT, SUITE, UPORT, PROJECTS } from './env.mjs';

export function findCli() {
  if (process.env.R215_CLAUDE_BIN) return process.env.R215_CLAUDE_BIN;
  for (const d of (process.env.PATH || '').split(':')) { const p = path.join(d, 'claude'); if (d && fs.existsSync(p)) return p; }
  return null;
}
export function requireEnv() {
  const bin = findCli();
  if (!bin) throw new Error('环境不满足:找不到真实命令行 claude(可用 R215_CLAUDE_BIN 指定路径)');
  if (!fs.existsSync('/usr/bin/sandbox-exec')) throw new Error('环境不满足:没有 /usr/bin/sandbox-exec,无法把命令行关进禁出站沙箱,拒绝裸跑');
  return bin;
}
/** 返回 { code, stdout, stderr, json }。命令行 90 秒没结束就由 perl alarm 结束它。 */
export function runCli(bin, args) {
  const env = {
    HOME, PATH: `/usr/bin:/bin:/usr/sbin:/sbin:${path.dirname(process.execPath)}:${path.dirname(bin)}`, TMPDIR: `${path.join(ROOT, 'tmp')}/`,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${UPORT}`, ANTHROPIC_API_KEY: 'sk-ant-fake-r215', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
  return new Promise((resolve) => {
    const p = spawn('/usr/bin/sandbox-exec', ['-f', path.join(SUITE, 'strict.sb'), '/usr/bin/perl', '-e', 'alarm 90; exec @ARGV', bin, ...args], { cwd: WS, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    p.stdout.on('data', (d) => { stdout += d; }); p.stderr.on('data', (d) => { stderr += d; });
    p.on('close', (code) => { let json = null; try { json = JSON.parse(stdout); } catch { /* 无结果 */ } resolve({ code, stdout, stderr, json }); });
  });
}
/** 热身一次:让命令行在隔离家目录里建出本工作区对应的项目目录,返回该目录名(= projectHash)。 */
export async function warmUp(bin) {
  fs.mkdirSync(PROJECTS, { recursive: true });
  const before = new Set(fs.readdirSync(PROJECTS));
  const r = await runCli(bin, ['-p', 'SPK0 你好', '--output-format', 'json', '--max-turns', '1']);
  const made = fs.readdirSync(PROJECTS).filter((d) => !before.has(d));
  if (made.length !== 1) throw new Error(`环境不满足:热身后应新出现 1 个项目目录,实际 ${JSON.stringify(made)};退出码 ${r.code};stderr 开头 ${r.stderr.slice(0, 200)}`);
  return made[0];
}
