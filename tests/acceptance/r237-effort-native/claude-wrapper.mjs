#!/usr/bin/env node
// 套在真实命令行外面的薄壳(仅 reject 阶段用):流式输入模式下,把「思考强度热切」控制请求按 $R237_ROOT/wrapper-mode 处理,其余原样透传。
//   mode=reject:回一个错误应答(模拟原生热切被拒);mode=hang:吞掉不回(模拟 5 秒内无响应);其他:透传。
// 被拦下的请求逐行记进 $R237_ROOT/wrapper-intercepts.log。非流式调用(--version 等)整个透传。
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';

const ROOT = process.env.R237_ROOT || '';
const REAL = process.env.R237_REAL_CLAUDE || '/Users/wsxwj/.npm-global/bin/claude';
const args = process.argv.slice(2);
if (!args.includes('--input-format')) {
  const r = spawnSync(REAL, args, { stdio: 'inherit' });
  process.exit(r.status ?? 1);
}
const mode = () => { try { return fs.readFileSync(path.join(ROOT, 'wrapper-mode'), 'utf8').trim(); } catch { return 'pass'; } };
const child = spawn(REAL, args, { stdio: ['pipe', 'inherit', 'inherit'] });
child.on('exit', (code, sig) => process.exit(code ?? (sig ? 1 : 0)));
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => { try { child.kill(s); } catch { /* 忽略 */ } });
child.stdin.on('error', () => { /* 子进程已退出 */ });
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg = null; try { msg = JSON.parse(line); } catch { /* 非 JSON 原样转 */ }
  const m = mode();
  const isEffortCtl = msg && msg.type === 'control_request' && (msg.request?.subtype === 'apply_flag_settings' || /effort/i.test(line)) && msg.request?.subtype !== 'initialize';
  if (isEffortCtl && (m === 'reject' || m === 'hang')) {
    try { fs.appendFileSync(path.join(ROOT, 'wrapper-intercepts.log'), `${JSON.stringify({ t: Date.now(), mode: m, line: line.slice(0, 300) })}\n`); } catch { /* 忽略 */ }
    if (m === 'reject') process.stdout.write(`${JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: msg.request_id, error: 'r237 rejected control request' } })}\n`);
    return;
  }
  child.stdin.write(`${line}\n`);
});
rl.on('close', () => { try { child.stdin.end(); } catch { /* 忽略 */ } });
