// 「会被杀的父进程」:起假命令行、按步骤推消息,然后自己 SIGKILL 自己,让假命令行的输入输出管道一起断开(取样 E14 / E17 的 selfKill)。
// 用法:node holder.mjs '<json>',json = { argv, cwd, env, steps:[{ send:{uuid,text,priority} } | { wait:毫秒 }] }
import { spawn } from 'node:child_process';

const cfg = JSON.parse(process.argv[2]);
const child = spawn(process.execPath, cfg.argv, { cwd: cfg.cwd, env: cfg.env, stdio: ['pipe', 'pipe', 'pipe'] });
child.stdout.on('data', () => {});
child.stderr.on('data', () => {});
for (const step of cfg.steps) {
  if (step.wait) await new Promise((r) => setTimeout(r, step.wait));
  if (step.send) child.stdin.write(`${JSON.stringify({ type: 'user', uuid: step.send.uuid, ...(step.send.priority ? { priority: step.send.priority } : {}), message: { role: 'user', content: step.send.text }, parent_tool_use_id: null, session_id: '' })}\n`);
}
process.kill(process.pid, 'SIGKILL');
