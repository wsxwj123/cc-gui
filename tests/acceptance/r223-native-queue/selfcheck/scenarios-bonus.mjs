// 附加场景(不在要求的十个之内):E1b 默认优先级合批、E7c 撤回后同编号重推被丢弃、E10a 斜杠命令切批、E15 回合中改模型与思考强度、E5c 强杀、E17c 登记残留开关。
import fs from 'node:fs';
import path from 'node:path';
import { sleep, MODEL0 as M } from './lib.mjs';
import { scenarios } from './scenarios.mjs';

const S = 'claude-sonnet-5-5';
const init = (m = M) => `init model=${m} perm=default`;
const turn = (uuids, m = M) => [init(m), `status requesting [${uuids.join(',')}]`, `message_start model=${m}`];
const asst = (m = M, kind = 'text') => `assistant [${kind}] model=${m}`;
const ok = (turns = 1) => `result success turns=${turns} is_error=false`;
const lc = (l, s) => `lifecycle ${l} ${s}`;
const exit0 = 'exit code=0 signal=-';
const asstRow = (n, parent, kind = 'text', m = M, effort = 'medium') => `assistant asst${n} parent=${parent} model=${m} [${kind}] effort=${effort}`;
const userA1 = (text) => [`q/enqueue content="${text}"`, 'q/dequeue', `user A1 parent=- content="${text}" perm=default`];
async function startSlow(c, text) { c.send('A1', text); await c.until(() => c.messageStarts() >= 1); }
async function finish(c, n) { await c.until(() => c.results() >= n); c.end(); await c.exited; }
const uuidOf = (c, label) => [...c.labels].find(([, l]) => l === label)[0];
const regCount = (c) => { try { return fs.readdirSync(path.join(c.home, '.claude', 'sessions')).length; } catch { return 0; } };
const caveat = '"<local-command-caveat>The command below was run directly in Claude Code, not sent to you as a request, and its output goes straight to the user. It\'s recorded here as context for later messages.</local-command-caveat>"';
const modelCmd = JSON.stringify(`<command-name>/model</command-name>\n            <command-message>model</command-message>\n            <command-args>${S}</command-args>`);
const modelOut = JSON.stringify(`<local-command-stdout>Set model to \`${S}\`</local-command-stdout>`);

scenarios.push(
  {
    id: 'E1b', bonus: true, desc: '回合进行中连推三条默认优先级(无工具边界):这一轮结束后合成一轮,编号取最后一条(取样 E1b;与派工说明里「单独成轮」不同,见报告)',
    async run(c) { await startSlow(c, 'A1 SLOW0.8'); c.send('N1', 'N1'); await sleep(30); c.send('N2', 'N2'); await sleep(30); c.send('N3', 'N3'); await finish(c, 2); },
    events: [lc('A1', 'queued'), lc('A1', 'started'), ...turn(['A1']), lc('N1', 'queued'), lc('N2', 'queued'), lc('N3', 'queued'), asst(), ok(), lc('A1', 'completed'), lc('N1', 'started'), lc('N2', 'started'), lc('N3', 'started'), ...turn(['N1', 'N2', 'N3']), asst(), ok(), lc('N1', 'completed'), lc('N2', 'completed'), lc('N3', 'completed'), exit0],
    transcript: [...userA1('A1 SLOW0.8'), 'q/enqueue content="N1"', 'q/enqueue content="N2"', 'q/enqueue content="N3"', asstRow(1, 'A1'), 'last-prompt', 'q/dequeue', 'q/dequeue', 'q/dequeue', 'user N3 parent=asst1 content="N1\\nN2\\nN3" merged=[N1,N2] perm=default', asstRow(2, 'N3'), 'last-prompt', 'cost-state'],
  },
  {
    id: 'E7c', bonus: true, desc: '撤回后用同一编号再推:直接丢弃,没有生命周期、不写入队记录、不执行',
    async run(c) {
      await startSlow(c, 'A1 SLOW0.8'); const l1 = c.send('L1', 'L1', { priority: 'later' }); await sleep(30);
      await c.control('cancel L1', { subtype: 'cancel_async_message', message_uuid: l1 }); c.resend(l1, 'L1');
      await finish(c, 1); await sleep(100);
    },
    events: [lc('A1', 'queued'), lc('A1', 'started'), ...turn(['A1']), lc('L1', 'queued'), lc('L1', 'cancelled'), 'ctl cancel L1 => {"cancelled":true}', asst(), ok(), lc('A1', 'completed'), exit0],
    transcript: [...userA1('A1 SLOW0.8'), 'q/enqueue content="L1"', 'q/dequeue', asstRow(1, 'A1'), 'last-prompt', 'cost-state'],
  },
  {
    id: 'E10a', bonus: true, desc: '三条 later:文字、斜杠命令、文字:斜杠命令把批次切开、单独成轮、顺序不变',
    async run(c) { await startSlow(c, 'A1 SLOW0.8'); c.send('L1', 'L1', { priority: 'later' }); await sleep(30); c.send('SL', '/context', { priority: 'later' }); await sleep(30); c.send('L3', 'L3', { priority: 'later' }); await finish(c, 4); },
    events: [lc('A1', 'queued'), lc('A1', 'started'), ...turn(['A1']), lc('L1', 'queued'), lc('SL', 'queued'), lc('L3', 'queued'), asst(), ok(), lc('A1', 'completed'), lc('L1', 'started'), ...turn(['L1']), asst(), ok(), lc('L1', 'completed'), lc('SL', 'started'), init(), asst(), ok(0), lc('SL', 'completed'), lc('L3', 'started'), ...turn(['L3']), asst(), ok(), lc('L3', 'completed'), exit0],
    transcript: [...userA1('A1 SLOW0.8'), 'q/enqueue content="L1"', 'q/enqueue content="/context"', 'q/enqueue content="L3"', asstRow(1, 'A1'), 'last-prompt', 'q/dequeue', 'user L1 parent=asst1 content="L1" perm=default', asstRow(2, 'L1'), 'last-prompt', 'q/dequeue', 'user u1 parent=asst2 content="<local-command-caveat>local command</local-command-caveat>" meta perm=default', 'user SL parent=u1 content="/context" perm=default', 'system/local_command', 'q/dequeue', 'user L3 parent=x1 content="L3" perm=default', asstRow(3, 'L3'), 'last-prompt', 'cost-state'],
  },
  {
    id: 'E15', bonus: true, desc: '回合中改模型与思考强度:工具边界之后的请求立即用新模型,思考强度从下一轮起生效;每次请求用的模型写进助手记录',
    async run(c) {
      await startSlow(c, 'A1 SLOW0.8 TOOL');
      await c.control('set_model', { subtype: 'set_model', model: S }); await c.control('apply_flag_settings', { subtype: 'apply_flag_settings', settings: { effortLevel: 'high' } });
      c.send('L1', 'L1', { priority: 'later' }); await finish(c, 2);
    },
    events: [lc('A1', 'queued'), lc('A1', 'started'), ...turn(['A1']), 'user replay', 'ctl set_model => {}', 'ctl apply_flag_settings => {}', lc('L1', 'queued'), asst(M, 'tool_use'), 'user tool_result', 'status requesting [A1]', `message_start model=${S}`, asst(S), ok(2), lc('A1', 'completed'), lc('L1', 'started'), ...turn(['L1'], S), asst(S), ok(), lc('L1', 'completed'), exit0],
    transcript: [...userA1('A1 SLOW0.8 TOOL'), 'q/enqueue content="L1"', asstRow(1, 'A1', 'tool_use'), 'user u1 parent=asst1 content=[tool_result]', asstRow(2, 'u1', 'text', S), `user u2 parent=asst2 content=${caveat} meta perm=default`, `user u3 parent=u2 content=${modelCmd} perm=default`, `user u4 parent=u3 content=${modelOut} perm=default`, 'last-prompt', 'q/dequeue', 'user L1 parent=u4 content="L1" perm=default', asstRow(3, 'L1', 'text', S, 'high'), 'last-prompt', 'cost-state'],
  },
  {
    id: 'E5c', bonus: true, desc: '排着 later 时被 SIGKILL:排着的消息只留 enqueue 记录,什么收尾都不写(连 cost-state 也没有),登记文件残留',
    async run(c) { await startSlow(c, 'A1 SLOW5'); c.send('L1', 'L1', { priority: 'later' }); await sleep(200); c.proc.kill('SIGKILL'); await c.exited; },
    check: (c) => [`registration files left after SIGKILL: ${regCount(c)}`],
    events: [lc('A1', 'queued'), lc('A1', 'started'), ...turn(['A1']), lc('L1', 'queued'), 'exit code=null signal=SIGKILL', 'registration files left after SIGKILL: 2'],
    transcript: [...userA1('A1 SLOW5'), 'q/enqueue content="L1"'],
  },
  {
    id: 'E17c', bonus: true, desc: '登记残留开关(推断,未取样):CGUI_FAKE_KEEP_SESSION_REG=1 时正常退出也不删登记,模拟被强杀后残留',
    env: { CGUI_FAKE_KEEP_SESSION_REG: '1' },
    async run(c) { c.send('A1', 'A1'); await finish(c, 1); },
    check: (c) => [`registration files left after normal exit: ${regCount(c)}`],
    events: [lc('A1', 'queued'), lc('A1', 'started'), ...turn(['A1']), asst(), ok(), lc('A1', 'completed'), exit0, 'registration files left after normal exit: 2'],
    transcript: [...userA1('A1'), asstRow(1, 'A1'), 'last-prompt', 'cost-state'],
  },
);
