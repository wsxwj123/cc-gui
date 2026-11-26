// 预览 + 提交一遍,把「与接口约定 3.2–3.4 不符的地方」收集成一个问题清单(空清单 = 放行且内容正确)。
// 收集而不是遇错即停:这样修复前的红,失败信息里能同时看到预览与提交各自的实际表现。
import fs from 'node:fs';
import { backupsOf, readSession } from './env.mjs';

export function previewBody(op, anchor, extra = {}) {
  if (op === 'trim-before-tool') return { toolUseId: anchor, ...extra };
  if (anchor && anchor.fromTimestamp) return { fromTimestamp: anchor.fromTimestamp, ...extra };
  return { uuid: anchor, ...extra };
}

/** expected(text) => 期望的新内容;expectBackup=改写前原文。 */
export async function rollbackFlow(ctx, sess, op, anchor, expectedText, { keepFileChecks = true } = {}) {
  const problems = [];
  const hash = sess.hash;
  const original = readSession(hash, sess.sid);
  const pv = await ctx.post(sess.sid, op, { projectHash: hash, dryRun: true, ...previewBody(op, anchor) });
  if (pv.status !== 200 || !pv.json || pv.json.ok !== true) {
    problems.push(`预览应为 200,实际 ${pv.status} ${pv.text.slice(0, 160)}`);
    return { problems, preview: pv, submit: null };
  }
  if (pv.json.compatibility !== 'compatible') problems.push(`预览 compatibility 应为 'compatible',实际 ${JSON.stringify(pv.json.compatibility)}`);
  if (pv.json.requiresNewSession !== false) problems.push(`预览 requiresNewSession 应为 false,实际 ${pv.json.requiresNewSession}`);
  if (keepFileChecks && readSession(hash, sess.sid) !== original) problems.push('预览不应改会话文件,但文件变了');
  if (keepFileChecks && backupsOf(hash, sess.sid).length !== 0) problems.push('预览不应写备份,但出现了备份文件');
  const sub = await ctx.post(sess.sid, op, { projectHash: hash, dryRun: false, baseVersion: pv.json.baseVersion, previewToken: pv.json.previewToken, ...previewBody(op, anchor) });
  if (sub.status !== 200 || !sub.json || sub.json.ok !== true) {
    problems.push(`提交应为 200,实际 ${sub.status} ${sub.text.slice(0, 160)}`);
    const now = readSession(hash, sess.sid);
    if (now !== original) problems.push('提交被拒后文件不应改变,但变了');
    return { problems, preview: pv, submit: sub };
  }
  if (sub.json.compatibility !== 'compatible') problems.push(`提交 compatibility 应为 'compatible',实际 ${JSON.stringify(sub.json.compatibility)}`);
  if (typeof sub.json.backupRef !== 'string' || !sub.json.backupRef) problems.push('提交应带非空 backupRef');
  if (sub.json.resultSessionId !== sess.sid) problems.push(`resultSessionId 应为原会话号,实际 ${sub.json.resultSessionId}`);
  const baks = backupsOf(hash, sess.sid);
  if (baks.length !== 1) problems.push(`应恰有 1 份备份,实际 ${baks.length}`);
  else if (fs.readFileSync(baks[0], 'utf8') !== original) problems.push('备份内容应与改写前原文逐字节相同');
  if (expectedText !== null && readSession(hash, sess.sid) !== expectedText) {
    const got = readSession(hash, sess.sid);
    problems.push(`新内容与 3.4 不符:期望 ${expectedText.length} 字节,实际 ${got.length} 字节;前 ${Math.min(got.length, expectedText.length)} 字节${got.startsWith(expectedText.slice(0, got.length)) ? '一致' : '不一致'}`);
  }
  return { problems, preview: pv, submit: sub };
}
