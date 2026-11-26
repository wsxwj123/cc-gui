// r215-rollback-pairing · 续接:合成会话先走回滚接口得到续接起点,再用真实命令行(沙箱内、本机假上游)续接一句,
// 核对假上游记下的消息结构:退出码 0、is_error=false、调用与结果全部配对,各形态再按取样结论(接口约定 3.4)逐条核对。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { WS, UPORT, newCtx, writeSession } from './helpers/env.mjs';
import { Sess } from './helpers/sessions.mjs';
import { FORMS } from './helpers/forms.mjs';
import { rollbackFlow } from './helpers/flow.mjs';
import { requireEnv, warmUp, runCli } from './helpers/cli.mjs';
import { startUpstream } from './helpers/fake-upstream.mjs';
import { checkForm } from './helpers/resume-check.mjs';

let bin; let up; let hash;
if (!process.env.R215_COLLECT_ONLY) before(async () => { bin = requireEnv(); up = await startUpstream(UPORT); hash = await warmUp(bin); });
if (!process.env.R215_COLLECT_ONLY) after(async () => { if (up) await up.stop(); });

async function resumeForm(name) {
  const s = new Sess(WS, hash); const x = FORMS[name](s);
  writeSession(hash, s.sid, s.toText());
  const fl = await rollbackFlow(newCtx(), s, 'trim', x.anchor, null);
  if (fl.problems.length) return fl.problems.map((p) => `${name}:回滚:${p}`);
  const n = up.records.length;
  const r = await runCli(bin, ['-p', `${x.newMarker} 续接后的提问`, '--resume', s.sid, '--output-format', 'json', '--max-turns', '1']);
  const out = [];
  if (r.code !== 0 || r.json?.is_error !== false) out.push(`${name}:续接应退出码 0 且 is_error=false,实际 退出码 ${r.code} is_error=${r.json?.is_error} stderr开头 ${r.stderr.slice(0, 160)}`);
  const msgs = up.records.slice(n).at(-1);
  if (!msgs) out.push(`${name}:假上游没有收到主请求`);
  else for (const p of checkForm(msgs, x)) out.push(`${name}:${p}\n    发出的消息:${msgs.map((m) => `${m.role}[${m.blocks.join(',')}]${m.markers.join('+')}`).join(' > ')}`);
  return out;
}
const group = async (names) => { const bad = []; for (const n of names) bad.push(...(await resumeForm(n))); assert.deepEqual(bad, [], `\n${bad.join('\n')}`); };

test('续接_回滚后没有结果的调用落在末尾(含拆开/并行/标题类/排队记录)_命令行补出错结果且全部配对', { timeout: 600000 }, async () => {
  await group(['末尾', '末尾后接标题类', '末尾一组并行都没结果', '这次回滚拆开且在末尾', '末尾后只有排队记录']);
});
test('续接_回滚后没有结果的调用落在中间(含并行一条有结果/拆开)_整次丢掉且全部配对', { timeout: 600000 }, async () => {
  await group(['中间没有结果', '中间并行只有一条有结果', '这次回滚拆开且在中间']);
});
test('续接_回滚后结果记录被截成几行_坏行前后的内容都在且全部配对', { timeout: 600000 }, async () => { await group(['结果记录被截成几行']); });
test('续接_回滚后废弃分支上的调用_不发送且重试分支都在', { timeout: 600000 }, async () => { await group(['废弃分支']); });
