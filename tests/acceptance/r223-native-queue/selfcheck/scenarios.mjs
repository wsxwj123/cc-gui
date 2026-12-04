// 十个场景:驱动脚本 + 按取样写死的期望(事件顺序与会话记录行)。期望值里的 A1 / L1 / N1 是消息标签,asstN / uN / attN 是假命令行自己生成的编号的标签。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sleep, MODEL0 as M } from './lib.mjs';

const HOLDER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'holder.mjs');

const init = (m = M, p = 'default') => `init model=${m} perm=${p}`;
const turn = (uuids, m = M) => [init(m), `status requesting [${uuids.join(',')}]`, `message_start model=${m}`];
const asst = (kind = 'text', m = M) => `assistant [${kind}] model=${m}`;
const ok = (turns = 1) => `result success turns=${turns} is_error=false`;
const lc = (l, s) => `lifecycle ${l} ${s}`;
const exit0 = 'exit code=0 signal=-';
const asstRow = (n, parent, kind = 'text', m = M, effort = 'medium') => `assistant asst${n} parent=${parent} model=${m} [${kind}] effort=${effort}`;
const userA1 = (text) => [`q/enqueue content="${text}"`, 'q/dequeue', `user A1 parent=- content="${text}" perm=default`];

/** 起一个慢回合并等到它已开始流式输出。 */
async function startSlow(c, text) { c.send('A1', text); await c.until(() => c.messageStarts() >= 1); }
async function finish(c, nResults) { await c.until(() => c.results() >= nResults); c.end(); await c.exited; }

export const scenarios = [];

scenarios.push({
  id: 'E1', desc: '回合进行中连推三条 later:这一轮结束后三条合成一轮,会话记录只写一行提问(编号取最后一条,其余进 mergedSendUuids,内容换行拼接)',
  async run(c) { await startSlow(c, 'A1 SLOW0.8'); c.send('L1', 'L1', { priority: 'later' }); await sleep(30); c.send('L2', 'L2', { priority: 'later' }); await sleep(30); c.send('L3', 'L3', { priority: 'later' }); await finish(c, 2); },
  check: (c) => { const caps = c.events.find((m) => m.subtype === 'init').capabilities; return [`init capabilities include interrupt_receipt_v1, interrupt_cancel_queued_v1, msg_lifecycle_v1: ${['interrupt_receipt_v1', 'interrupt_cancel_queued_v1', 'msg_lifecycle_v1'].every((x) => caps.includes(x))}`]; },
  events: [lc('A1', 'queued'), lc('A1', 'started'), ...turn(['A1']), lc('L1', 'queued'), lc('L2', 'queued'), lc('L3', 'queued'), asst(), ok(), lc('A1', 'completed'), lc('L1', 'started'), lc('L2', 'started'), lc('L3', 'started'), ...turn(['L1', 'L2', 'L3']), asst(), ok(), lc('L1', 'completed'), lc('L2', 'completed'), lc('L3', 'completed'), exit0, 'init capabilities include interrupt_receipt_v1, interrupt_cancel_queued_v1, msg_lifecycle_v1: true'],
  transcript: [...userA1('A1 SLOW0.8'), 'q/enqueue content="L1"', 'q/enqueue content="L2"', 'q/enqueue content="L3"', asstRow(1, 'A1'), 'last-prompt', 'q/dequeue', 'q/dequeue', 'q/dequeue', 'user L3 parent=asst1 content="L1\\nL2\\nL3" merged=[L1,L2] perm=default', asstRow(2, 'L3'), 'last-prompt', 'cost-state'],
});

scenarios.push({
  id: 'E1d', desc: '有工具边界的回合:默认优先级的消息在工具边界并入当前轮(remove + queued_command),later 留到这一轮之后单独成轮',
  async run(c) { await startSlow(c, 'A1 SLOW0.8 TOOL'); c.send('L1', 'L1', { priority: 'later' }); await sleep(30); c.send('N1', 'N1'); await finish(c, 2); },
  events: [lc('A1', 'queued'), lc('A1', 'started'), ...turn(['A1']), lc('L1', 'queued'), lc('N1', 'queued'), asst('tool_use'), 'user tool_result', lc('N1', 'started'), 'status requesting [A1,N1]', `message_start model=${M}`, asst(), lc('N1', 'completed'), ok(2), lc('A1', 'completed'), lc('L1', 'started'), ...turn(['L1']), asst(), ok(), lc('L1', 'completed'), exit0],
  transcript: [...userA1('A1 SLOW0.8 TOOL'), 'q/enqueue content="L1"', 'q/enqueue content="N1"', asstRow(1, 'A1', 'tool_use'), 'user u1 parent=asst1 content=[tool_result]', 'q/remove content="N1" reason=absorbed_mid_turn cmd=N1 delivery=yes', 'attachment/queued_command att1 parent=u1 prompt="N1" src=N1', asstRow(2, 'att1'), 'last-prompt', 'q/dequeue', 'user L1 parent=asst2 content="L1" perm=default', asstRow(3, 'L1'), 'last-prompt', 'cost-state'],
});

scenarios.push({
  id: 'E3', desc: '撤回:排着的返回 true 并写一行无内容的 dequeue;已开始 / 已完成的返回 false;被撤回的不进合并批次',
  async run(c) {
    await startSlow(c, 'A1 SLOW0.8');
    c.send('L1', 'L1', { priority: 'later' }); await sleep(30); c.send('L2', 'L2', { priority: 'later' }); await sleep(30); const l3 = c.send('L3', 'L3', { priority: 'later' });
    await c.control('cancel L3', { subtype: 'cancel_async_message', message_uuid: l3 });
    await c.until(() => c.results() >= 2);
    const l1 = [...c.labels].find(([, l]) => l === 'L1')[0]; const a1 = [...c.labels].find(([, l]) => l === 'A1')[0];
    await c.control('cancel L1', { subtype: 'cancel_async_message', message_uuid: l1 });
    await c.control('cancel A1', { subtype: 'cancel_async_message', message_uuid: a1 });
    c.end(); await c.exited;
  },
  events: [lc('A1', 'queued'), lc('A1', 'started'), ...turn(['A1']), lc('L1', 'queued'), lc('L2', 'queued'), lc('L3', 'queued'), lc('L3', 'cancelled'), 'ctl cancel L3 => {"cancelled":true}', asst(), ok(), lc('A1', 'completed'), lc('L1', 'started'), lc('L2', 'started'), ...turn(['L1', 'L2']), asst(), ok(), lc('L1', 'completed'), lc('L2', 'completed'), 'ctl cancel L1 => {"cancelled":false}', 'ctl cancel A1 => {"cancelled":false}', exit0],
  transcript: [...userA1('A1 SLOW0.8'), 'q/enqueue content="L1"', 'q/enqueue content="L2"', 'q/enqueue content="L3"', 'q/dequeue', asstRow(1, 'A1'), 'last-prompt', 'q/dequeue', 'q/dequeue', 'user L2 parent=asst1 content="L1\\nL2" merged=[L1] perm=default', asstRow(2, 'L2'), 'last-prompt', 'cost-state'],
});

scenarios.push({
  id: 'E4', desc: '普通中断:回执列出还排着的编号;被停那一轮出错误结果并写「[Request interrupted by user]」;排着的消息随后合成一轮自动开始',
  async run(c) {
    await startSlow(c, 'A1 SLOW1.5'); c.send('L1', 'L1', { priority: 'later' }); await sleep(30); c.send('L2', 'L2', { priority: 'later' }); await sleep(30);
    await c.control('interrupt', { subtype: 'interrupt' });
    await finish(c, 2);
  },
  events: [lc('A1', 'queued'), lc('A1', 'started'), ...turn(['A1']), lc('L1', 'queued'), lc('L2', 'queued'), 'ctl interrupt => {"still_queued":["L1","L2"]}', 'user interrupted', 'result error_during_execution turns=2 is_error=true', lc('A1', 'cancelled'), lc('L1', 'started'), lc('L2', 'started'), ...turn(['L1', 'L2']), asst(), ok(), lc('L1', 'completed'), lc('L2', 'completed'), exit0],
  transcript: [...userA1('A1 SLOW1.5'), 'q/enqueue content="L1"', 'q/enqueue content="L2"', 'user u1 parent=A1 content=[text:[Request interrupted by user]] harness', 'q/dequeue', 'q/dequeue', 'user L2 parent=u1 content="L1\\nL2" merged=[L1] perm=default', asstRow(1, 'L2'), 'last-prompt', 'cost-state'],
});

scenarios.push({
  id: 'E5a', desc: '排着 later 时关闭标准输入:跑完手上这一轮与排着的消息再退出,退出码 0',
  async run(c) { await startSlow(c, 'A1 SLOW0.8'); c.send('L1', 'L1', { priority: 'later' }); await sleep(30); c.end(); await c.exited; },
  events: [lc('A1', 'queued'), lc('A1', 'started'), ...turn(['A1']), lc('L1', 'queued'), asst(), ok(), lc('A1', 'completed'), lc('L1', 'started'), ...turn(['L1']), asst(), ok(), lc('L1', 'completed'), exit0],
  transcript: [...userA1('A1 SLOW0.8'), 'q/enqueue content="L1"', asstRow(1, 'A1'), 'last-prompt', 'q/dequeue', 'user L1 parent=asst1 content="L1" perm=default', asstRow(2, 'L1'), 'last-prompt', 'cost-state'],
});

scenarios.push({
  id: 'E5b', desc: '排着 later 时被中止(SIGTERM):排着的消息只留 enqueue 记录,不出队、不出结果;只追加 cost-state;退出码 143(退出码是推断)',
  async run(c) { await startSlow(c, 'A1 SLOW5'); c.send('L1', 'L1', { priority: 'later' }); await sleep(30); c.send('L2', 'L2', { priority: 'later' }); await sleep(200); c.proc.kill('SIGTERM'); await c.exited; },
  events: [lc('A1', 'queued'), lc('A1', 'started'), ...turn(['A1']), lc('L1', 'queued'), lc('L2', 'queued'), 'exit code=143 signal=-'],
  transcript: [...userA1('A1 SLOW5'), 'q/enqueue content="L1"', 'q/enqueue content="L2"', 'cost-state'],
});

scenarios.push({
  id: 'E12', desc: '无工具回合里 later、默认、later 混排:默认的先单独成一轮(不与 later 合批),两条 later 随后合成一轮',
  async run(c) { await startSlow(c, 'A1 SLOW0.8'); c.send('L1', 'L1', { priority: 'later' }); await sleep(30); c.send('N1', 'N1'); await sleep(30); c.send('L2', 'L2', { priority: 'later' }); await finish(c, 3); },
  events: [lc('A1', 'queued'), lc('A1', 'started'), ...turn(['A1']), lc('L1', 'queued'), lc('N1', 'queued'), lc('L2', 'queued'), asst(), ok(), lc('A1', 'completed'), lc('N1', 'started'), ...turn(['N1']), asst(), ok(), lc('N1', 'completed'), lc('L1', 'started'), lc('L2', 'started'), ...turn(['L1', 'L2']), asst(), ok(), lc('L1', 'completed'), lc('L2', 'completed'), exit0],
  transcript: [...userA1('A1 SLOW0.8'), 'q/enqueue content="L1"', 'q/enqueue content="N1"', 'q/enqueue content="L2"', asstRow(1, 'A1'), 'last-prompt', 'q/dequeue', 'user N1 parent=asst1 content="N1" perm=default', asstRow(2, 'N1'), 'last-prompt', 'q/dequeue', 'q/dequeue', 'user L2 parent=asst2 content="L1\\nL2" merged=[L1] perm=default', asstRow(3, 'L2'), 'last-prompt', 'cost-state'],
});

scenarios.push({
  id: 'E13', desc: '带 cancel_queued 的中断:排着的全部撤回,每条在会话记录写一行 remove(cleared_on_cancel,带编号与原文),不再出队;最后一条结果是错误,退出码 1',
  async run(c) {
    await startSlow(c, 'A1 SLOW1.5'); c.send('L1', 'L1', { priority: 'later' }); await sleep(30); c.send('L2', 'L2', { priority: 'later' }); await sleep(30);
    await c.control('interrupt(cancel_queued)', { subtype: 'interrupt', cancel_queued: true });
    await c.until(() => c.results() >= 1); await sleep(100); c.end(); await c.exited;
  },
  events: [lc('A1', 'queued'), lc('A1', 'started'), ...turn(['A1']), lc('L1', 'queued'), lc('L2', 'queued'), lc('L1', 'cancelled'), lc('L2', 'cancelled'), 'ctl interrupt(cancel_queued) => {"still_queued":[],"cancelled":["L1","L2"]}', 'user interrupted', 'result error_during_execution turns=2 is_error=true', lc('A1', 'cancelled'), 'exit code=1 signal=-'],
  transcript: [...userA1('A1 SLOW1.5'), 'q/enqueue content="L1"', 'q/enqueue content="L2"', 'q/remove content="L1" reason=cleared_on_cancel cmd=L1', 'q/remove content="L2" reason=cleared_on_cancel cmd=L2', 'user u1 parent=A1 content=[text:[Request interrupted by user]] harness', 'cost-state'],
});

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function waitExit(pid, ms = 20000) { const t0 = Date.now(); while (alive(pid) && Date.now() - t0 < ms) await sleep(20); return !alive(pid); }
function launchHolder(c, steps) {
  const cfg = { argv: c.argv, cwd: c.ws, env: c.env, steps };
  const h = spawn(process.execPath, [HOLDER, JSON.stringify(cfg)], { stdio: 'ignore' });
  return new Promise((resolve) => h.on('exit', (code, signal) => resolve(signal)));
}
function fakePid(c) { return JSON.parse(fs.readFileSync(path.join(c.ctl, 'launch-ws.jsonl'), 'utf8').trim().split('\n')[0]).pid; }
const sessDir = (c) => path.join(c.home, '.claude', 'sessions');
const regFiles = (c) => { try { return fs.readdirSync(sessDir(c)).sort(); } catch { return []; } };

scenarios.push({
  id: 'E14', holder: true, desc: '排着 later 时父进程被杀(输入输出管道一起断):假命令行不因管道断开提前退出,跑完这一轮与排着的消息再退出,并删掉登记',
  async run(c) {
    const a1 = c.mk('A1'); const l1 = c.mk('L1');
    const sig = await launchHolder(c, [{ send: { uuid: a1, text: 'A1 SLOW1' } }, { wait: 300 }, { send: { uuid: l1, text: 'L1', priority: 'later' } }, { wait: 300 }]);
    const pid = fakePid(c);
    await sleep(300);
    const lines = [`holder killed by ${sig}`, `orphan alive 300ms after holder died: ${alive(pid)}`];
    lines.push(`orphan exited by itself: ${await waitExit(pid)}`, `registration files left: ${regFiles(c).length}`);
    return lines;
  },
  events: ['holder killed by SIGKILL', 'orphan alive 300ms after holder died: true', 'orphan exited by itself: true', 'registration files left: 0'],
  transcript: [...userA1('A1 SLOW1'), 'q/enqueue content="L1"', asstRow(1, 'A1'), 'last-prompt', 'q/dequeue', 'user L1 parent=asst1 content="L1" perm=default', asstRow(2, 'L1'), 'last-prompt', 'cost-state'],
});

scenarios.push({
  id: 'E17b', holder: true, desc: '进程登记:启动即写 <pid>.json 与 <pid>.<哈希>.key;父进程被杀后,排着的消息全部跑完之前一直保留,之后删除再退出',
  async run(c) {
    const a1 = c.mk('A1'); const l1 = c.mk('L1');
    const done = launchHolder(c, [{ send: { uuid: a1, text: 'A1 BASHSLEEP1.5' } }, { wait: 500 }, { send: { uuid: l1, text: 'L1 SLOW1', priority: 'later' } }, { wait: 400 }]);
    const lines = [];
    const t0 = Date.now();
    while (!regFiles(c).some((f) => f.endsWith('.json')) && Date.now() - t0 < 5000) await sleep(10);
    const pid = fakePid(c);
    const files = regFiles(c);
    const keyName = files.find((f) => /^\d+\.[0-9a-f]{64}\.key$/.test(f));
    const j = JSON.parse(fs.readFileSync(path.join(sessDir(c), `${pid}.json`), 'utf8'));
    lines.push(`registration files: json=${files.includes(`${pid}.json`)} key=${Boolean(keyName)} key-prefix-is-pid=${Boolean(keyName) && keyName.startsWith(`${pid}.`)}`);
    lines.push(`json fields: ${Object.keys(j).join(',')}`);
    lines.push(`json values: sessionId-ok=${j.sessionId === c.sid} cwd-ok=${j.cwd === c.ws} pid-ok=${j.pid === pid} kind=${j.kind} entrypoint=${j.entrypoint} version=${j.version}`);
    lines.push(`key content: ${fs.readFileSync(path.join(sessDir(c), keyName), 'utf8')}`);
    lines.push(`holder killed by ${await done}`);
    await sleep(200);
    lines.push(`orphan alive while Bash tool still running: ${alive(pid)}, registration files: ${regFiles(c).length}`);
    const t1 = Date.now();
    const l1Started = () => c.transcriptLines().some((l) => l.startsWith('user L1 '));
    while (!l1Started() && Date.now() - t1 < 15000) await sleep(20);
    lines.push(`queued L1 started: ${l1Started()}, registration files: ${regFiles(c).length}`);
    lines.push(`orphan exited by itself: ${await waitExit(pid)}, registration files left: ${regFiles(c).length}`);
    return lines;
  },
  events: [
    'registration files: json=true key=true key-prefix-is-pid=true',
    'json fields: pid,sessionId,cwd,startedAt,version,peerProtocol,peerFeatures,kind,entrypoint,pidDomain',
    'json values: sessionId-ok=true cwd-ok=true pid-ok=true kind=interactive entrypoint=sdk-ts version=2.1.334',
    'key content: {"peerToken":"FAKE-PEER-TOKEN-NOT-A-REAL-SECRET","pidDomain":"darwin"}',
    'holder killed by SIGKILL',
    'orphan alive while Bash tool still running: true, registration files: 2',
    'queued L1 started: true, registration files: 2',
    'orphan exited by itself: true, registration files left: 0',
  ],
  transcript: ['q/enqueue content="A1 BASHSLEEP1.5"', 'q/dequeue', 'user A1 parent=- content="A1 BASHSLEEP1.5" perm=default', asstRow(1, 'A1', 'tool_use'), 'q/enqueue content="L1 SLOW1"', 'user u1 parent=asst1 content=[tool_result]', asstRow(2, 'u1'), 'last-prompt', 'q/dequeue', 'user L1 parent=asst2 content="L1 SLOW1" perm=default', asstRow(3, 'L1'), 'last-prompt', 'cost-state'],
});
