#!/usr/bin/env node
// 假 claude:本套件只打 /api/fork 等接口,不期望真的起命令行;万一被起,按最小方式应答后退出。
//   · 流式输入(--input-format stream-json):对所有 control_request 回成功,输入关闭后退出码 0。
//   · -p / --print:读完标准输入后打印一行固定文字。
//   · --version / --help 给短输出。
import fs from 'node:fs';
import readline from 'node:readline';

const argv = process.argv.slice(2);
const argOf = (n) => {
  const i = argv.indexOf(n);
  if (i >= 0) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`${n}=`));
  return eq === undefined ? undefined : eq.slice(n.length + 1);
};
if (argv.includes('--version') || argv.includes('-v')) { console.log('99.0.0 (Claude Code)'); process.exit(0); }
if (argv.includes('--help') || argv.includes('-h')) { console.log('Usage: claude [options]'); process.exit(0); }

if (argOf('--input-format') === 'stream-json') {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg; try { msg = JSON.parse(line); } catch { return; }
    if (msg.type !== 'control_request') return;
    process.stdout.write(`${JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } })}\n`);
  });
  await new Promise((resolve) => rl.on('close', resolve));
  process.exit(0);
}

if (argv.includes('-p') || argv.includes('--print')) {
  try { fs.readFileSync(0); } catch { /* 标准输入关闭也算读完 */ }
  process.stdout.write('r222 测试用固定输出\n');
  process.exit(0);
}
console.log('fake claude: nothing to do');
process.exit(0);
