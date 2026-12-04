// 假命令行自检:一条命令跑完 E1 / E1d / E3 / E4 / E5a / E5b / E12 / E13 / E14 / E17b 十个场景,外加 E1b / E7c / E10a / E15 / E5c / E17c 六个附加场景。
//   node tests/acceptance/r223-native-queue/selfcheck/run.mjs [场景编号 ...]
// 每个场景把事件顺序与会话记录行(编号换标签、时间戳略去)和脚本里写死的期望逐行比对,打印通过 / 不通过与差异;有一个不通过则退出码 1。
// 家目录与工作区建在系统临时目录的物理路径下,跑完删除;不起后端、不起页面、不占端口。
import { Cli, ROOT, cleanupRoot, diffLines } from './lib.mjs';
import { scenarios } from './scenarios.mjs';
import './scenarios-bonus.mjs';

const want = process.argv.slice(2);
const todo = scenarios.filter((s) => !want.length || want.includes(s.id));
let failed = 0;
try {
  for (const sc of todo) {
    const c = new Cli(sc.id, { noSpawn: Boolean(sc.holder), extraEnv: sc.env || {} });
    let actualEvents; let actualTranscript; let crash = null;
    try {
      const extra = await sc.run(c);
      if (sc.holder) actualEvents = extra;
      else {
        actualEvents = c.summaryLines();
        if (c.exit) actualEvents.push(`exit code=${c.exit.code} signal=${c.exit.signal || '-'}`);
        if (sc.check) actualEvents.push(...sc.check(c));
      }
      actualTranscript = c.transcriptLines();
    } catch (e) { crash = e; } finally { if (c.proc && c.exit === undefined) c.proc.kill('SIGKILL'); }
    const diffs = crash ? [`  脚本异常: ${crash.message}`] : [...diffLines(sc.events, actualEvents).map((d) => `[事件]${d}`), ...diffLines(sc.transcript, actualTranscript).map((d) => `[会话记录]${d}`)];
    if (diffs.length) { failed += 1; console.log(`不通过 ${sc.id}${sc.bonus ? '(附加)' : ''}  ${sc.desc}`); console.log(diffs.join('\n')); if (c.stderr) console.log(`  标准错误: ${c.stderr.slice(0, 400)}`); } else console.log(`通过 ${sc.id}${sc.bonus ? '(附加)' : ''}  ${sc.desc}`);
  }
} finally { cleanupRoot(); }
console.log(`\n${todo.length - failed}/${todo.length} 通过${failed ? `,${failed} 个不通过` : ''}  (临时目录 ${ROOT} 已清理)`);
process.exit(failed ? 1 : 0);
