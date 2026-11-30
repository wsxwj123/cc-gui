// r215-rollback-pairing · 续接:合成会话先走回退接口(r217 起是原生回退:提交只记回退点、不改写会话记录),
// 再用真实命令行(沙箱内、本机假上游)按回退点续接一句(--resume-session-at=<回退点>、有要丢弃的那一轮时加 --resume-drops-turn=<提问编号>),
// 核对假上游记下的消息结构:退出码 0、is_error=false、模型看到的对话止于回退点(目标及之后的内容都不在)、调用与结果全部配对,各形态再按取样结论逐条核对。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { WS, UPORT, newCtx, writeSession } from './helpers/env.mjs';
import { Sess } from './helpers/sessions.mjs';
import { FORMS } from './helpers/forms.mjs';
import { nativeRollback, expectAnchorNotFound } from './helpers/flow.mjs';
import { requireEnv, warmUp, runCli } from './helpers/cli.mjs';
import { startUpstream } from './helpers/fake-upstream.mjs';
import { checkForm } from './helpers/resume-check.mjs';

let bin; let up; let hash;
if (!process.env.R215_COLLECT_ONLY) before(async () => { bin = requireEnv(); up = await startUpstream(UPORT); hash = await warmUp(bin); });
if (!process.env.R215_COLLECT_ONLY) after(async () => { if (up) await up.stop(); });

async function resumeForm(name) {
  const s = new Sess(WS, hash); const x = FORMS[name](s);
  const out0 = [];
  writeSession(hash, s.sid, s.toText());
  if (x.notFound) return (await expectAnchorNotFound(newCtx(), s, x.anchor)).map((p) => `${name}:${p}`);
  const fl = await nativeRollback(newCtx(), s, x.anchor);
  if (fl.problems.length) return fl.problems.map((p) => `${name}:回退:${p}`);
  const pt = fl.point;
  if (x.fork !== undefined) {
    // 接口 3.0.4 第 ④ 条:往前多退一步,回退点在没完成工具调用的那条回复之前;丢弃段里除目标提问外没有别的提问,仍交给命令行校验。
    if (pt.forkAtUuid !== x.fork) out0.push(`${name}:回退点应是第一条提问 ${x.fork},实际 ${pt.forkAtUuid}`);
    if (pt.dropsTurnUuid !== x.anchor) out0.push(`${name}:dropsTurnUuid 应是目标提问 ${x.anchor},实际 ${pt.dropsTurnUuid}`);
  }
  const n = up.records.length;
  const args = ['-p', `${x.newMarker} 续接后的提问`, '--resume', s.sid, `--resume-session-at=${pt.forkAtUuid}`, ...(pt.dropsTurnUuid ? [`--resume-drops-turn=${pt.dropsTurnUuid}`] : []), '--output-format', 'json', '--max-turns', '1'];
  const r = await runCli(bin, args);
  const out = out0;
  if (r.code !== 0 || r.json?.is_error !== false) out.push(`${name}:按回退点续接应退出码 0 且 is_error=false,实际 退出码 ${r.code} is_error=${r.json?.is_error} stderr开头 ${r.stderr.slice(0, 160)}`);
  const msgs = up.records.slice(n).at(-1);
  if (!msgs) out.push(`${name}:假上游没有收到主请求`);
  else for (const p of checkForm(msgs, x)) out.push(`${name}:${p}\n    发出的消息:${msgs.map((m) => `${m.role}[${m.blocks.join(',')}]${m.markers.join('+')}`).join(' > ')}`);
  return out;
}
const group = async (names) => { const bad = []; for (const n of names) bad.push(...(await resumeForm(n))); assert.deepEqual(bad, [], `\n${bad.join('\n')}`); };

test('续接_目标提问紧跟在没完成工具调用的回复之后(含标题类/并行/排队记录)_回退点退到那条回复之前_调用与结果全部配对_没完成的调用不在对话里', { timeout: 600000 }, async () => {
  await group(['末尾', '末尾后接标题类', '末尾一组并行都没结果', '末尾后只有排队记录']);
});
test('续接_目标提问是工具运行时插进来的(拆开,在末尾与在中间)_不在当前分支_回退404且什么都不改', { timeout: 600000 }, async () => {
  await group(['这次回滚拆开且在末尾', '这次回滚拆开且在中间']);
});
test('续接_原生回退后没有结果的调用落在中间(含并行一条有结果)_整次丢掉且全部配对_对话止于回退点', { timeout: 600000 }, async () => {
  await group(['中间没有结果', '中间并行只有一条有结果']);
});
test('续接_原生回退后废弃分支上的调用_不发送且重试分支都在_对话止于回退点', { timeout: 600000 }, async () => { await group(['废弃分支']); });
